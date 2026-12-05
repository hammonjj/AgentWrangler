import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeTurnDigest, createTurnState, reduceTurnLines } from '../src/claude/turnFacts';
import { readTranscriptSummary } from '../src/claude/transcriptTail';
import { codexTurnDigest, summarizeRolloutLines } from '../src/codex/rollout';
import { askOf } from '../src/core/needsReply';
import {
  buildTurnDigest,
  emptyTurnFacts,
  followUpOf,
  leadOf,
  relativeToFolder,
  stripMarkdown,
  testCommandIn,
  TurnDigestMemo,
  type TurnDigest,
} from '../src/shared/turnDigest';
import { mkAssistant, mkText, mkToolResult, mkToolUse, mkUser } from './fixtures';

// Synthetic transcripts only: paths under /Users/test/proj, invented text.
const CWD = '/Users/test/proj';
const ENDED = '2026-08-24T17:05:00.000Z';

const prompt = (text = 'Do the thing') => mkUser(text);
const reply = (text: string, msgId = 'msg_reply') => mkAssistant([mkText(text)], 'end_turn', { msgId, timestamp: ENDED });
const call = (name: string, input: Record<string, unknown>, id: string) => mkAssistant([mkToolUse(name, input, id)], 'tool_use', { msgId: `msg_${id}` });
const result = (id: string, opts: { isError?: boolean; tur?: unknown } = {}) =>
  mkUser([mkToolResult('ok', id, opts.isError === true)], opts.tur === undefined ? {} : { toolUseResult: opts.tur });
const editResult = (file: string, lines: string[]) => ({ filePath: file, structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] });

function digestOf(lines: string[], startSeen = true): TurnDigest | undefined {
  const turn = reduceTurnLines(createTurnState(startSeen), lines);
  return claudeTurnDigest(new TurnDigestMemo(), 'claude:s1', turn, CWD);
}

describe('turn digest: Claude fixtures', () => {
  it('a plain done: lead, no ask, no files, no tests', () => {
    const d = digestOf([prompt(), reply('Renamed the helper and updated its callers. Nothing else changed.\n\nDetails follow.')]);
    expect(d).toEqual({
      leadSentence: 'Renamed the helper and updated its callers.',
      lead: 'Renamed the helper and updated its callers. Nothing else changed.',
      leadMore: true,
      files: [],
      tests: { result: 'none' },
      endedAt: Date.parse(ENDED),
    });
  });

  it('a question: the matched sentence is the ask', () => {
    const d = digestOf([prompt(), reply('I found two ways to fix it.\n\nShould I keep the old flag, or remove it?')]);
    expect(d?.ask).toBe('Should I keep the old flag, or remove it?');
    expect(d?.leadSentence).toBe('I found two ways to fix it.');
  });

  it('a failed test run: tests fail with the runner kind', () => {
    const d = digestOf([
      prompt(),
      call('Bash', { command: 'cd /Users/test/proj && npx vitest run' }, 't1'),
      result('t1', { isError: true }),
      reply('Two tests fail in the parser.'),
    ]);
    expect(d?.tests).toEqual({ result: 'fail', kind: 'vitest' });
  });

  it('a passing run after a failing one: the last test-like command wins', () => {
    const d = digestOf([
      prompt(),
      call('Bash', { command: 'npm test' }, 't1'),
      result('t1', { isError: true }),
      call('Bash', { command: 'npm test' }, 't2'),
      result('t2'),
      reply('Fixed; the suite passes.'),
    ]);
    expect(d?.tests).toEqual({ result: 'pass', kind: 'npm' });
  });

  it('no tests: other commands ran, tests is none', () => {
    const d = digestOf([prompt(), call('Bash', { command: 'git status' }, 'b1'), result('b1'), reply('The tree is clean.')]);
    expect(d?.tests).toEqual({ result: 'none' });
  });

  it('a piped or backgrounded test run is not guessed', () => {
    const piped = digestOf([prompt(), call('Bash', { command: 'npm test 2>&1 | tail -20' }, 't1'), result('t1'), reply('Done.')]);
    expect(piped?.tests).toBeUndefined();
    const bg = digestOf([prompt(), call('Bash', { command: 'npm test', run_in_background: true }, 't1'), result('t1'), reply('Done.')]);
    expect(bg?.tests).toBeUndefined();
  });

  it('a multi-file edit: relative paths in first-touched order, line counts summed', () => {
    const d = digestOf([
      prompt(),
      call('Edit', { file_path: `${CWD}/src/a.ts`, old_string: 'x', new_string: 'y' }, 'e1'),
      result('e1', { tur: editResult(`${CWD}/src/a.ts`, ['-x', '+y', '+z']) }),
      call('Write', { file_path: `${CWD}/src/new.ts`, content: 'one\ntwo\n' }, 'e2'),
      result('e2', { tur: { type: 'create', filePath: `${CWD}/src/new.ts`, content: 'one\ntwo\n', structuredPatch: [] } }),
      call('MultiEdit', { file_path: `${CWD}/src/a.ts`, edits: [] }, 'e3'),
      result('e3', { tur: editResult(`${CWD}/src/a.ts`, ['-q', '+r']) }),
      call('Edit', { file_path: '/Users/test/other/c.ts', old_string: 'a', new_string: 'b' }, 'e4'),
      result('e4', { tur: editResult('/Users/test/other/c.ts', [' ctx', '-a', '+b']) }),
      call('Edit', { file_path: `${CWD}/src/failed.ts`, old_string: 'a', new_string: 'b' }, 'e5'),
      result('e5', { isError: true }),
      reply('Split the module in two.'),
    ]);
    expect(d?.files).toEqual(['src/a.ts', 'src/new.ts', '/Users/test/other/c.ts']);
    expect(d?.added).toBe(6);
    expect(d?.removed).toBe(3);
  });

  it('an edit whose size is unknown leaves the counts absent, never zero', () => {
    const d = digestOf([prompt(), call('Edit', { file_path: `${CWD}/a.ts` }, 'e1'), result('e1'), reply('Done.')]);
    expect(d?.files).toEqual(['a.ts']);
    expect(d).not.toHaveProperty('added');
    expect(d).not.toHaveProperty('removed');
  });

  it('a reply with a follow-up: the sentence that names it', () => {
    const d = digestOf([
      prompt(),
      reply('Added the retry.\n\nThe backoff constant is a guess, so it is worth a look before you merge. Everything else is covered.'),
    ]);
    expect(d?.followUp).toBe('The backoff constant is a guess, so it is worth a look before you merge.');
    expect(d?.ask).toBeUndefined();
  });

  it('a turn whose start was not read: files and tests absent, the reply still digested', () => {
    const d = digestOf([call('Edit', { file_path: `${CWD}/a.ts` }, 'e1'), result('e1', { tur: editResult(`${CWD}/a.ts`, ['+a']) }), reply('Done here.')], false);
    expect(d).not.toHaveProperty('files');
    expect(d).not.toHaveProperty('tests');
    expect(d?.leadSentence).toBe('Done here.');
  });

  it('a turn still going has no digest; a new prompt drops the old turn', () => {
    expect(digestOf([prompt(), call('Bash', { command: 'ls' }, 'b1')])).toBeUndefined();
    const d = digestOf([prompt(), call('Edit', { file_path: `${CWD}/a.ts` }, 'e1'), result('e1'), reply('First.'), prompt('Again'), reply('Second.')]);
    expect(d?.files).toEqual([]);
    expect(d?.leadSentence).toBe('Second.');
  });

  it('the reply is the latest assistant message, its text blocks joined', () => {
    const d = digestOf([
      prompt(),
      mkAssistant([mkText('Let me look.')], 'tool_use', { msgId: 'm1' }),
      call('Bash', { command: 'ls' }, 'b1'),
      result('b1'),
      mkAssistant([mkText('All three files exist.')], null, { msgId: 'm2' }),
      mkAssistant([mkText('Nothing to change.')], 'end_turn', { msgId: 'm2', timestamp: ENDED }),
    ]);
    expect(d?.lead).toBe('All three files exist. Nothing to change.');
  });
});

describe('turn digest: once per turn', () => {
  it('is computed once per turn however many snapshots ask', () => {
    const memo = new TurnDigestMemo();
    let turn = reduceTurnLines(createTurnState(true), [prompt(), reply('First turn.')]);
    for (let i = 0; i < 10; i++) claudeTurnDigest(memo, 'claude:s1', turn, CWD);
    expect(memo.computations).toBe(1);

    turn = reduceTurnLines(turn, [prompt('next'), reply('Second turn.', 'msg_2')]);
    for (let i = 0; i < 10; i++) expect(claudeTurnDigest(memo, 'claude:s1', turn, CWD)?.leadSentence).toBe('Second turn.');
    expect(memo.computations).toBe(2);

    // Lines that are not part of a turn (titles, metadata) do not cause a recompute.
    turn = reduceTurnLines(turn, [JSON.stringify({ type: 'ai-title', aiTitle: 'x' })]);
    claudeTurnDigest(memo, 'claude:s1', turn, CWD);
    expect(memo.computations).toBe(2);
  });

  it('forgets sessions it is not asked to keep', () => {
    const memo = new TurnDigestMemo();
    const facts = { ...emptyTurnFacts('p1', true), endedAt: 1 };
    memo.get('a', facts, (f) => buildTurnDigest(f));
    memo.retain(new Set());
    memo.get('a', facts, (f) => buildTurnDigest(f));
    expect(memo.computations).toBe(2);
  });
});

describe('turn digest: through the transcript reader', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('carries a tool call in one read to its result in the next', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-digest-'));
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, `${[prompt(), call('Bash', { command: 'pytest -q' }, 't1')].join('\n')}\n`);
    const first = await readTranscriptSummary(file);
    expect(first?.turn?.facts.lastTest).toEqual({ kind: 'pytest' });
    fs.appendFileSync(file, `${[result('t1'), reply('All green.')].join('\n')}\n`);
    const second = await readTranscriptSummary(file, { ...first!, mtimeMs: 0 });
    const d = claudeTurnDigest(new TurnDigestMemo(), 'claude:s1', second?.turn, CWD);
    expect(d?.tests).toEqual({ result: 'pass', kind: 'pytest' });
    expect(d?.leadSentence).toBe('All green.');
  });
});

describe('turn digest: Codex rollouts', () => {
  const line = (type: string, payload: unknown, timestamp = '2026-09-17T12:00:00.000Z') => JSON.stringify({ timestamp, type, payload });

  it('gives the reply, applied patches and end time, and leaves tests absent', () => {
    const summary = summarizeRolloutLines([
      line('session_meta', { id: '019abc00-0000-7000-8000-000000000001', cwd: CWD }),
      line('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      line('event_msg', { type: 'patch_apply_end', call_id: 'c1', success: true, changes: {
        [`${CWD}/src/a.ts`]: { type: 'update', unified_diff: '@@ -1 +1,2 @@\n-old\n+new\n+more' },
        [`${CWD}/src/b.ts`]: { type: 'add', content: 'x\n' },
      } }),
      line('event_msg', { type: 'patch_apply_end', call_id: 'c2', success: false, changes: { [`${CWD}/src/c.ts`]: { type: 'update', unified_diff: '+x' } } }),
      line('event_msg', { type: 'task_complete', last_agent_message: 'Moved the parser. Want me to delete the old one?' }, '2026-09-17T12:03:00.000Z'),
    ], '/Users/test/rollout.jsonl', 100)!;
    const d = codexTurnDigest(new TurnDigestMemo(), 'codex:x', summary);
    expect(d).toEqual({
      leadSentence: 'Moved the parser.',
      lead: 'Moved the parser. Want me to delete the old one?',
      ask: 'Want me to delete the old one?',
      files: ['src/a.ts', 'src/b.ts'],
      added: 3,
      removed: 1,
      endedAt: Date.parse('2026-09-17T12:03:00.000Z'),
    });
  });

  it('a turn spanning the head/tail gap does not claim its files', () => {
    const summary = summarizeRolloutLines([
      line('session_meta', { id: '019abc00-0000-7000-8000-000000000002', cwd: CWD }),
      line('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      '{"type":"aw-gap"}',
      line('event_msg', { type: 'task_complete', last_agent_message: 'Done.' }),
    ], '/Users/test/rollout.jsonl', 100)!;
    expect(codexTurnDigest(new TurnDigestMemo(), 'codex:y', summary)).not.toHaveProperty('files');
  });
});

describe('turn digest: text helpers', () => {
  it('strips markdown from the lead and skips headings, code and tables', () => {
    const lead = leadOf('## Summary\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n\n**Fixed** the `parse()` bug in [the reader](http://x). See e.g. the test.');
    expect(lead?.sentence).toBe('Fixed the parse() bug in the reader.');
    expect(lead?.paragraph).toBe('Fixed the parse() bug in the reader. See e.g. the test.');
    expect(leadOf('```\nonly code\n```')).toBeUndefined();
    expect(leadOf(undefined)).toBeUndefined();
  });

  it('clips the lead sentence to 140 and the paragraph to 300 characters', () => {
    const long = `${'word '.repeat(100)}end.`;
    const lead = leadOf(long)!;
    expect(lead.sentence.length).toBeLessThanOrEqual(140);
    expect(lead.paragraph.length).toBeLessThanOrEqual(300);
    expect(lead.sentence.endsWith('…')).toBe(true);
    expect(lead.more).toBe(true);
  });

  it('finds follow-ups only from the phrase list', () => {
    expect(followUpOf('All done. Tests pass.')).toBeUndefined();
    expect(followUpOf('Done.\n\nNext steps: none.\n\nNothing is still open.')).toBeUndefined();
    expect(followUpOf('Done. No follow-up needed.')).toBeUndefined();
    expect(followUpOf('Done.\n\n- You may want to restart the daemon.')).toBe('You may want to restart the daemon.');
  });

  it('classifies test-like commands and how far their exit status can be trusted', () => {
    expect(testCommandIn('npm test')).toEqual({ kind: 'npm', trust: 'exact' });
    expect(testCommandIn('npm run test:unit')).toEqual({ kind: 'npm', trust: 'exact' });
    expect(testCommandIn('CI=1 timeout 600 pnpm vitest run src')).toEqual({ kind: 'vitest', trust: 'exact' });
    expect(testCommandIn('npm test && npm run build')).toEqual({ kind: 'npm', trust: 'pass-only' });
    expect(testCommandIn('npm test; echo done')).toEqual({ kind: 'npm', trust: 'none' });
    expect(testCommandIn('npm test || true')).toEqual({ kind: 'npm', trust: 'none' });
    expect(testCommandIn('go test ./... 2>&1 | tail')).toEqual({ kind: 'go', trust: 'none' });
    expect(testCommandIn('python -m pytest -q')?.kind).toBe('pytest');
    expect(testCommandIn('cargo test')?.kind).toBe('cargo');
    expect(testCommandIn('dotnet test')?.kind).toBe('dotnet');
    expect(testCommandIn('npx jest --ci')?.kind).toBe('jest');
    expect(testCommandIn('npm run typecheck')).toBeUndefined();
    expect(testCommandIn('git log --grep test')).toBeUndefined();
  });

  it('a pass-only command that failed is not called a test failure', () => {
    const d = digestOf([prompt(), call('Bash', { command: 'npm test && npm run build' }, 't1'), result('t1', { isError: true }), reply('Build broke.')]);
    expect(d?.tests).toBeUndefined();
  });

  it('relative paths only inside the folder', () => {
    expect(relativeToFolder('/Users/test/proj/a.ts', '/Users/test/proj')).toBe('a.ts');
    expect(relativeToFolder('/Users/test/project2/a.ts', '/Users/test/proj')).toBe('/Users/test/project2/a.ts');
    expect(relativeToFolder('/x/a.ts', undefined)).toBe('/x/a.ts');
  });

  it('stripMarkdown keeps snake_case and paths intact', () => {
    expect(stripMarkdown('Set `max_retries` in src/my_file.ts to *three*.')).toBe('Set max_retries in src/my_file.ts to three.');
  });
});

describe('askOf', () => {
  it('returns the asking sentence for each rule, and nothing when nothing asks', () => {
    expect(askOf('Fixed it.\n\nWhich option do you prefer, A or B?')).toBe('Which option do you prefer, A or B?');
    expect(askOf('Ready to go. Let me know if you want the old API kept.')).toBe('Let me know if you want the old API kept.');
    expect(askOf('Ready.\n\nPlease confirm the target branch.')).toBe('Please confirm the target branch.');
    expect(askOf('All done, tests pass.')).toBeUndefined();
    expect(askOf('')).toBeUndefined();
    expect(askOf(undefined)).toBeUndefined();
  });
});
