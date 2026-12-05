/**
 * What a session's last finished turn did, as data (#206, triage inbox S5): one
 * source for the Inbox row's summary and evidence lines (S4) and the handoff
 * card (S6).
 *
 * A provider collects `TurnFacts` while it reads the transcript, and the daemon
 * turns them into a `TurnDigest` once per turn (`TurnDigestMemo`). Everything
 * here is pure. The digest holds reply text and file paths, so it rides the
 * session snapshot to the browser and is **never logged** and never written to
 * an attention record.
 *
 * The rule throughout: a fact that is not known is absent, never guessed and
 * never zero.
 */

/** The family of test runner a test-like command used. */
export type TestCommandKind = 'npm' | 'vitest' | 'jest' | 'pytest' | 'go' | 'cargo' | 'dotnet';

export interface TurnTests {
  /**
   * `pass` / `fail`: the turn's last test-like command exited 0 / non-zero.
   * `none`: the whole turn was read and no test-like command ran in it.
   */
  result: 'pass' | 'fail' | 'none';
  /** Which runner, for `pass` and `fail`. */
  kind?: TestCommandKind;
}

export interface TurnDigest {
  /** First sentence of the reply's opening paragraph, markdown stripped, at most 140 characters. */
  leadSentence?: string;
  /** The reply's opening paragraph, markdown stripped, at most 300 characters. */
  lead?: string;
  /** The reply says more than `lead` shows (the handoff card's *Show the rest*). */
  leadMore?: boolean;
  /** The sentence the reply heuristic matched as asking the person something (`needsReplyReason`). */
  ask?: string;
  /** A sentence naming a follow-up ("worth a look before you merge"), from a short phrase list. */
  followUp?: string;
  /**
   * Files the turn changed with Edit, Write or MultiEdit (Claude) or an applied
   * patch (Codex), in first-touched order: relative to the session folder when
   * inside it, else absolute. `[]` when the whole turn was read and it changed
   * nothing; absent when part of the turn was not read.
   */
  files?: string[];
  /** Lines added and removed across `files`. Absent when `files` is empty or any change's size is unknown. */
  added?: number;
  removed?: number;
  /** Absent when unknown: part of the turn unread, or the last test command's exit status unreliable (piped, backgrounded). */
  tests?: TurnTests;
  /** ms epoch the turn's final reply was written. */
  endedAt?: number;
}

/**
 * Provider-neutral facts about one turn, accumulated as the transcript is read.
 * In memory only.
 */
export interface TurnFacts {
  /** Identifies the turn: the prompt line's id, or `tail` for a turn whose start was not read. */
  turnId: string;
  /** Bumped on every change, so a memo can tell a turn that grew from one it already digested. */
  version: number;
  /** The turn's start was read, so absent edits and tests mean none happened. */
  startSeen: boolean;
  /** Text of the latest assistant message, capped (`capReply`). */
  reply?: string;
  /** ms epoch of the final reply line, set only while the turn's last assistant line ended it. */
  endedAt?: number;
  /** Changed files (as written in the transcript, usually absolute), insertion-ordered. */
  files: string[];
  added: number;
  removed: number;
  /** Some change's line counts could not be read. */
  countsUnknown: boolean;
  /** The last test-like command of the turn; `outcome` absent when its exit status is unreliable or not yet in. */
  lastTest?: { kind: TestCommandKind; outcome?: 'pass' | 'fail' };
}

export function emptyTurnFacts(turnId: string, startSeen: boolean): TurnFacts {
  return { turnId, version: 0, startSeen, files: [], added: 0, removed: 0, countsUnknown: false };
}

/** A copy safe to mutate (the arrays are the only nested state). */
export function cloneTurnFacts(f: TurnFacts): TurnFacts {
  return { ...f, files: [...f.files], lastTest: f.lastTest ? { ...f.lastTest } : undefined };
}

/** Cap on distinct files remembered per turn. */
export const MAX_TURN_FILES = 200;

export function noteFileChanged(f: TurnFacts, file: string, lines?: { added: number; removed: number }): void {
  if (!f.files.includes(file) && f.files.length < MAX_TURN_FILES) f.files.push(file);
  if (lines) {
    f.added += lines.added;
    f.removed += lines.removed;
  } else {
    f.countsUnknown = true;
  }
  f.version++;
}

const REPLY_HEAD = 6000;
const REPLY_TAIL = 6000;

/** Keep the head (for the lead) and the tail (for the ask and follow-up) of a long reply. */
export function capReply(text: string): string {
  if (text.length <= REPLY_HEAD + REPLY_TAIL) return text;
  return `${text.slice(0, REPLY_HEAD)}\n\n${text.slice(-REPLY_TAIL)}`;
}

/** `+`/`-` lines of a unified diff, headers excluded. */
export function countPatchLines(lines: Iterable<string>): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** Lines in a newly written file's content. */
export function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  const n = content.split('\n').length;
  return content.endsWith('\n') ? n - 1 : n;
}

// ---- test-like commands ----------------------------------------------------

const RUNNER = /^(?:(?:npx|bunx|pnpx)\s+|(?:pnpm|yarn)\s+(?:exec\s+|dlx\s+)?)?/;

const TEST_COMMANDS: Array<[TestCommandKind, RegExp]> = [
  ['vitest', new RegExp(`${RUNNER.source}vitest(?:\\s|$)`)],
  ['jest', new RegExp(`${RUNNER.source}jest(?:\\s|$)`)],
  ['npm', /^(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?(?:test|t)(?:[:\s]|$)/],
  ['npm', /^npm\s+(?:--prefix\s+\S+\s+|-C\s+\S+\s+)(?:run\s+)?test(?:[:\s]|$)/],
  ['pytest', /^(?:(?:uv|poetry|pipenv)\s+run\s+)?(?:python3?\s+-m\s+)?pytest(?:\s|$)/],
  ['go', /^go\s+test(?:\s|$)/],
  ['cargo', /^cargo\s+(?:test|nextest)(?:\s|$)/],
  ['dotnet', /^dotnet\s+test(?:\s|$)/],
];

/** Drop what wraps a command without changing what it is: env assignments, `time`, `timeout N`, `env`. */
function bareCommand(segment: string): string {
  let s = segment.trim();
  for (;;) {
    const next = s
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/, '')
      .replace(/^(?:time|env|command)\s+/, '')
      .replace(/^timeout\s+(?:-\S+\s+)*\d+[smh]?\s+/, '');
    if (next === s) return s;
    s = next;
  }
}

/** The runner kind when this single command (no pipes or chains) is test-like. */
export function testKindOf(command: string): TestCommandKind | undefined {
  const bare = bareCommand(command);
  for (const [kind, re] of TEST_COMMANDS) if (re.test(bare)) return kind;
  return undefined;
}

/**
 * Find a test-like command in a shell command line, and say how far its exit
 * status can be trusted from the whole line's:
 * - `exact`: the line's status is the test's (the test is the last statement, not piped);
 * - `pass-only`: a zero status means the test passed, a non-zero one could be a later step;
 * - `none`: neither (piped, or followed by `;` / `||`).
 * The last test-like statement wins. Undefined when nothing in the line is test-like.
 */
export function testCommandIn(line: string): { kind: TestCommandKind; trust: 'exact' | 'pass-only' | 'none' } | undefined {
  // Statements and the separators between them. Quotes are not parsed: a test
  // command line rarely quotes `&&`, and a miss only costs a blank.
  const parts = line.split(/(&&|\|\||;|\n)/);
  const statements: string[] = [];
  const seps: string[] = [];
  parts.forEach((p, i) => (i % 2 === 0 ? statements.push(p) : seps.push(p)));
  let found: { kind: TestCommandKind; trust: 'exact' | 'pass-only' | 'none' } | undefined;
  statements.forEach((stmt, i) => {
    // `|` but not `|&`-free `2>&1`: split pipes, keeping redirections intact.
    const pipeline = stmt.split(/\|(?!\|)/);
    const kind = testKindOf(pipeline[0].replace(/\s+\d?>&?\d?\S*/g, ' '));
    if (!kind) return;
    if (pipeline.length > 1) {
      found = { kind, trust: 'none' };
      return;
    }
    const after = seps.slice(i).filter((_, j) => statements[i + j + 1]?.trim());
    if (after.length === 0) found = { kind, trust: 'exact' };
    else if (after.every((s) => s === '&&')) found = { kind, trust: 'pass-only' };
    else found = { kind, trust: 'none' };
  });
  return found;
}

/** The outcome a test command's exit status supports, given how far it can be trusted. */
export function testOutcome(trust: 'exact' | 'pass-only' | 'none', failed: boolean): 'pass' | 'fail' | undefined {
  if (trust === 'none') return undefined;
  if (!failed) return 'pass';
  return trust === 'exact' ? 'fail' : undefined;
}

// ---- reply text --------------------------------------------------------------

/** Markdown to plain text, one line: inline marks, links, headings, list markers and quotes go. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text: string, max: number): { text: string; clipped: boolean } {
  if (text.length <= max) return { text, clipped: false };
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return { text: `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`, clipped: true };
}

/** Paragraphs that read as prose: not code, not a table, not a lone heading or rule. */
function proseParagraphs(text: string): string[] {
  const noCode = text.replace(/```[\s\S]*?```/g, '\n\n');
  const out: string[] = [];
  for (const raw of noCode.split(/\n\s*\n/)) {
    const lines = raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .filter((l) => !/^\s*\|/.test(l)) // table rows
      .filter((l) => !/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)); // rules
    // A heading on its own line names the section; the prose is what follows.
    const body = lines.filter((l) => !/^\s{0,3}#{1,6}\s/.test(l));
    const plain = stripMarkdown(body.join('\n'));
    if (plain) out.push(plain);
  }
  return out;
}

const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|Dr|Mr|Mrs|Ms|No)\.$/i;

/** Split plain text into sentences, keeping abbreviations and file names together. */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  const re = /[.!?]+(?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const end = m.index + m[0].length;
    if (ABBREVIATION.test(text.slice(start, end))) continue;
    const s = text.slice(start, end).trim();
    if (s) out.push(s);
    start = end;
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

export interface Lead {
  sentence: string;
  paragraph: string;
  more: boolean;
}

/** The reply's opening paragraph and its first sentence, markdown stripped and clipped. */
export function leadOf(reply: string | undefined): Lead | undefined {
  if (!reply) return undefined;
  const paras = proseParagraphs(reply);
  if (paras.length === 0) return undefined;
  const first = paras[0];
  const sentence = clip(sentences(first)[0] ?? first, 140).text;
  const paragraph = clip(first, 300);
  return { sentence, paragraph: paragraph.text, more: paragraph.clipped || paras.length > 1 || /```/.test(reply) };
}

/**
 * Phrases that name something left for the person to do or check. Short on
 * purpose: a false follow-up is noise on every card it lands on.
 */
const FOLLOW_UP =
  /\b(worth (a|another) (look|check|glance)|before (you|we) (merge|ship|release|deploy)|follow[- ]?up|you (may|might|will|'ll) (want|need) to|you should (check|run|review|restart|test)|left (open|for you|to do)|still (needs?|to do|open|pending)|not (yet )?(done|verified|tested|covered)|a restart is needed|needs a restart|todo\b)/i;

/** A sentence that names the follow-up only to say there is none ("Follow-ups: none", "nothing left open"). */
const NO_FOLLOW_UP = /\b(none|nothing|n\/a|no (follow[- ]?ups?|open (items|questions)|further))\b/i;

/** The last sentence of the reply that names a follow-up, markdown stripped, at most 200 characters. */
export function followUpOf(reply: string | undefined, exclude?: string): string | undefined {
  if (!reply) return undefined;
  let found: string | undefined;
  for (const para of proseParagraphs(reply)) {
    for (const s of sentences(para)) if (FOLLOW_UP.test(s) && !NO_FOLLOW_UP.test(s) && s !== exclude) found = s;
  }
  return found === undefined ? undefined : clip(found, 200).text;
}

/** A path relative to `cwd` when it is inside it, else unchanged. */
export function relativeToFolder(file: string, cwd: string | undefined): string {
  if (!cwd) return file;
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
  return file.startsWith(base) ? file.slice(base.length) : file;
}

// ---- the digest --------------------------------------------------------------

/**
 * Turn facts into a digest. `ask` is the sentence the reply heuristic matched
 * (`askOf` in `core/needsReply.ts`), passed in because that heuristic lives
 * with the status code. `tests: false` is for a provider that does not read
 * test runs, so "no test ran" cannot be told from "not looked for".
 */
export function buildTurnDigest(facts: TurnFacts, opts: { cwd?: string; ask?: string; tests?: boolean } = {}): TurnDigest {
  const d: TurnDigest = {};
  const lead = leadOf(facts.reply);
  if (lead) {
    d.leadSentence = lead.sentence;
    d.lead = lead.paragraph;
    if (lead.more) d.leadMore = true;
  }
  if (opts.ask) d.ask = opts.ask;
  const followUp = followUpOf(facts.reply, opts.ask);
  if (followUp) d.followUp = followUp;
  if (facts.startSeen) {
    d.files = facts.files.map((f) => relativeToFolder(f, opts.cwd));
    if (facts.files.length > 0 && !facts.countsUnknown) {
      d.added = facts.added;
      d.removed = facts.removed;
    }
  }
  if (opts.tests === false) {
    // Not tracked by this provider: absent, never `none`.
  } else if (facts.lastTest) {
    if (facts.lastTest.outcome) d.tests = { result: facts.lastTest.outcome, kind: facts.lastTest.kind };
  } else if (facts.startSeen) {
    d.tests = { result: 'none' };
  }
  if (facts.endedAt !== undefined) d.endedAt = facts.endedAt;
  return d;
}

/**
 * One digest per turn per session, however many snapshots ask for it. Keyed by
 * the turn's id and version, so a turn that grows is digested again and a turn
 * that has not changed never is.
 */
export class TurnDigestMemo {
  private bySession = new Map<string, { turnKey: string; digest: TurnDigest }>();
  /** How many digests were built: tests use it to prove one per turn. */
  computations = 0;

  get(sessionKey: string, facts: TurnFacts, build: (facts: TurnFacts) => TurnDigest): TurnDigest {
    const turnKey = `${facts.turnId}#${facts.version}`;
    const hit = this.bySession.get(sessionKey);
    if (hit && hit.turnKey === turnKey) return hit.digest;
    this.computations++;
    const digest = build(facts);
    this.bySession.set(sessionKey, { turnKey, digest });
    return digest;
  }

  /** Forget sessions not in `keep`, so the memo is bounded by the sessions shown. */
  retain(keep: Set<string>): void {
    for (const k of [...this.bySession.keys()]) if (!keep.has(k)) this.bySession.delete(k);
  }
}
