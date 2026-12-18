/**
 * Bounded, incremental reader for Claude Code transcript JSONL files.
 *
 * Transcripts can be tens of MB; we never read more than ~1 MiB in a pass.
 * A per-file byte offset (always on a line boundary) lets watcher-driven
 * updates read only appended bytes.
 *
 * The parsing core is pure (Buffer/string in, summary out) for unit testing;
 * only `readTranscriptSummary` touches the filesystem.
 */
import * as fs from 'node:fs/promises';
import type { PrLink } from '../shared/model';
import {
  applyTaskChanges,
  finishedTaskIdsIn,
  launchedTaskOf,
  stoppedTaskOf,
  type BackgroundTaskRef,
} from './backgroundTasks';
import { createTurnState, reduceTurnLines, type ClaudeTurnState } from './turnFacts';

export const TAIL_CHUNK_BYTES = 256 * 1024;
export const MAX_CHUNK_BYTES = 1024 * 1024;
export const HEAD_CHUNK_BYTES = 64 * 1024;

export interface LastMeaningful {
  kind: 'assistant' | 'user' | 'queue-operation';
  /** message.stop_reason for assistant lines ("end_turn", "tool_use", null while streaming). */
  stopReason?: string | null;
  timestamp?: string;
}

/**
 * A `result` line's own error fields (#75), when the transcript carries one.
 * Distinct from `lastMeaningful`: a `result` line is a turn-end summary, not
 * itself a user/assistant turn boundary, so it is tracked alongside rather
 * than folded into it.
 */
export interface LastResultError {
  isError: boolean;
  apiErrorStatus?: number;
}

export interface TranscriptSummary {
  lastMeaningful?: LastMeaningful;
  /**
   * Text blocks of the most recent assistant line that had any. Claude Code
   * writes one line per content block, so the final line of a finished turn is
   * normally the reply text; this is what says whether that reply asked for
   * anything (waiting) or just reported (done).
   */
  lastAssistantText?: string;
  /**
   * Wire id of the model behind the most recent reply (`claude-opus-5`, …).
   * Last-wins like everything else here, so a session the user switched models
   * in reports the one currently answering.
   */
  model?: string;
  /** Last {"type":"ai-title"} seen — the freshest model-generated title. */
  aiTitle?: string;
  /** Last {"type":"last-prompt"} seen (~200 char preview of the user's last prompt). */
  lastPrompt?: string;
  /** `slug` field stamped on user/assistant lines (kebab-case of the first prompt). */
  slug?: string;
  cwd?: string;
  gitBranch?: string;
  prLink?: PrLink;
  /**
   * The most recent `result` line's error fields (#75), when the transcript
   * has one. Most Claude Code versions never write a `result` line to the
   * transcript file at all — this is additive for the ones that do (or come
   * to) so a bare 429 is still visible to status derivation without a
   * session host's `latest` cache.
   */
  lastResultError?: LastResultError;
  /**
   * Background tasks this transcript launched and has not yet seen end (#60),
   * oldest first. Only what the tail reads covers: a launch older than the
   * first tail read is not known, which errs towards today's Done.
   */
  backgroundTasks?: BackgroundTaskRef[];
  /**
   * Subagents this session has launched, with id, label, status, and type.
   * Only what the tail reads covers: older launches may not be known.
   * Capped at a reasonable size to prevent unbounded growth.
   */
  subagentList?: import('../shared/model').SubagentInfo[];
  /**
   * Facts of the latest turn (#206): its reply, the files it changed and its
   * last test run, for the turn digest. Absent until the reader has seen lines.
   * Reply text and paths: never log it.
   */
  turn?: ClaudeTurnState;
  /** Head-read fallback title, fetched at most once per file. */
  firstUserText?: string;
  headReadDone: boolean;
  /** File offset just past the last complete line processed (a '\n' boundary). */
  byteOffset: number;
  mtimeMs: number;
  sizeBytes: number;
  /**
   * When this conversation began: the transcript file's creation time.
   *
   * Exact rather than approximate, for two reasons that are both properties of
   * how Claude Code writes these files. It creates no transcript until the
   * first prompt, so the file is born with the conversation; and `--resume`
   * appends to the same file under the same id, so the birth time survives
   * every later process. Checked against this machine's transcripts: of 229
   * files whose first line carried a timestamp, every one agreed with its
   * birth time to within a second.
   *
   * Absent when the filesystem does not keep one (`birthtimeMs` of 0, or later
   * than the mtime, which is how a few report "unknown").
   */
  startedAtMs?: number;
}

const NL = 0x0a;

/**
 * Split a chunk into complete lines. `endOffset` is the index just past the
 * last '\n' in the buffer (0 if none) — a trailing partial line is excluded
 * and will be re-read on the next pass. With `startsMidLine`, everything up
 * to (and including) the first '\n' is discarded — this both drops the
 * partial first line of a mid-file read and neutralizes a UTF-8 character
 * split at the read boundary.
 */
export function splitCompleteLines(buf: Buffer, startsMidLine: boolean): { lines: string[]; endOffset: number } {
  let start = 0;
  if (startsMidLine) {
    const firstNl = buf.indexOf(NL);
    if (firstNl === -1) return { lines: [], endOffset: 0 };
    start = firstNl + 1;
  }
  const lastNl = buf.lastIndexOf(NL);
  if (lastNl === -1 || lastNl < start) return { lines: [], endOffset: startsMidLine ? start : 0 };

  const text = buf.subarray(start, lastNl).toString('utf8');
  const lines = text.length === 0 ? [] : text.split('\n');
  return { lines, endOffset: lastNl + 1 };
}

/** Fields extractable from a parsed chunk (forward pass, last-wins ≡ backwards scan). */
export type SummaryPartial = Pick<
  TranscriptSummary,
  | 'lastMeaningful'
  | 'lastAssistantText'
  | 'model'
  | 'aiTitle'
  | 'lastPrompt'
  | 'slug'
  | 'cwd'
  | 'gitBranch'
  | 'prLink'
  | 'lastResultError'
> & {
  /** Background tasks launched in this chunk, in order. */
  tasksOpened?: BackgroundTaskRef[];
  /** Ids of background tasks this chunk saw end. */
  tasksClosed?: string[];
  /** Subagents launched in this chunk. */
  subagentListOpened?: SubagentLaunch[];
  /** Ids of subagents this chunk saw complete: a tool-use id, or the agent id a task notification names. */
  subagentListClosed?: string[];
  /** Launches whose result named the subagent's own transcript, by tool-use id. */
  subagentListBound?: Array<{ id: string; agentId: string }>;
  /** Agent ids a `SendMessage` in this chunk addressed: a finished subagent so addressed is working again. */
  subagentListReopened?: Array<{ agentId: string; atMs?: number }>;
};

type SubagentLaunch = { id: string; label: string; agentType?: string; background?: boolean; launchedAtMs?: number };

/** Cap on the reply text kept per transcript; `needsReply` only reads the tail anyway. */
const MAX_REPLY_CHARS = 4000;

/** Joined text blocks of an assistant message's content, or undefined when there are none. */
function assistantText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text as string)
    .join('\n')
    .trim();
  if (!text) return undefined;
  return text.length > MAX_REPLY_CHARS ? text.slice(-MAX_REPLY_CHARS) : text;
}

export function parseSummaryLines(lines: string[]): SummaryPartial {
  const out: SummaryPartial = {};
  for (const line of lines) {
    if (!line) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // partial flush / corruption — skip the line, keep going
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.isSidechain === true) continue; // subagent lines are not this session's state

    if (typeof obj.cwd === 'string') out.cwd = obj.cwd;
    if (typeof obj.gitBranch === 'string') out.gitBranch = obj.gitBranch;
    if (typeof obj.slug === 'string') out.slug = obj.slug;

    switch (obj.type) {
      case 'assistant': {
        out.lastMeaningful = {
          kind: 'assistant',
          stopReason: obj.message?.stop_reason ?? null,
          timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
        };
        const text = assistantText(obj.message?.content);
        if (text !== undefined) out.lastAssistantText = text;
        // `<synthetic>` marks a message Claude Code wrote itself (an interrupt,
        // a local error); it names no model and must not overwrite the real one.
        const model = obj.message?.model;
        if (typeof model === 'string' && model.length > 0 && !model.startsWith('<')) out.model = model;
        // Extract Agent/Task tool_use calls
        extractSubagentLaunches(obj.message?.content, timestampMs(obj.timestamp), out);
        break;
      }
      case 'user': {
        out.lastMeaningful = {
          kind: 'user',
          timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
        };
        const content = obj.message?.content;
        // A real prompt starts a new turn, so the previous reply is spent. Tool
        // results are also `user` lines but belong to the turn in progress.
        if (!isToolResultOnly(content)) out.lastAssistantText = undefined;
        const launched = launchedTaskOf(obj.toolUseResult, timestampMs(obj.timestamp));
        if (launched) (out.tasksOpened ??= []).push(launched);
        const stopped = stoppedTaskOf(obj.toolUseResult);
        if (stopped) (out.tasksClosed ??= []).push(stopped);
        if (typeof content === 'string') closeTasks(out, content);
        // Extract tool results and task-notifications to mark subagents done
        extractSubagentCompletions(content, obj.toolUseResult, out);
        break;
      }
      case 'queue-operation':
        out.lastMeaningful = {
          kind: 'queue-operation',
          timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
        };
        // The enqueue is written the moment a task ends, even while the agent
        // is idle; the user line it becomes may come much later.
        if (obj.operation === 'enqueue' && typeof obj.content === 'string') closeTasks(out, obj.content);
        break;
      case 'task-notification':
        if (typeof obj.task_id === 'string') {
          (out.subagentListClosed ??= []).push(obj.task_id);
        }
        break;
      case 'ai-title':
        if (typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) out.aiTitle = obj.aiTitle.trim();
        break;
      case 'last-prompt':
        if (typeof obj.lastPrompt === 'string' && obj.lastPrompt.trim()) out.lastPrompt = obj.lastPrompt.trim();
        break;
      case 'result':
        out.lastResultError = {
          isError: obj.is_error === true,
          apiErrorStatus: typeof obj.api_error_status === 'number' ? obj.api_error_status : undefined,
        };
        break;
      case 'pr-link':
        if (typeof obj.prUrl === 'string') {
          out.prLink = {
            prNumber: typeof obj.prNumber === 'number' ? obj.prNumber : 0,
            prUrl: obj.prUrl,
            prRepository: typeof obj.prRepository === 'string' ? obj.prRepository : undefined,
          };
        }
        break;
      default:
        break; // attachment, atis-latch, file-history-*, unknown → metadata, ignore
    }
  }
  return out;
}

/** Extract Agent/Task tool_use launches from assistant content. */
function extractSubagentLaunches(content: unknown, launchedAtMs: number | undefined, out: SummaryPartial): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === 'tool_use') {
      const toolName = block.name;
      // A message to a finished subagent starts it working again under the same
      // agent id; its next task notification ends it. Unknown ids are dropped
      // at merge time (a teammate name, or an agent this transcript never ran).
      if (toolName === 'SendMessage' && typeof block.input?.to === 'string' && block.input.to) {
        (out.subagentListReopened ??= []).push({ agentId: block.input.to, atMs: launchedAtMs });
      }
      if (toolName === 'Agent' || toolName === 'Task') {
        const input = block.input;
        if (input && typeof input === 'object') {
          // The tool_use id is the only id a launch has; the agent id arrives with its result.
          const id = block.id;
          if (typeof id === 'string' && id) {
            const label = typeof input.description === 'string' && input.description ? input.description : id.slice(0, 8);
            const agentType = typeof input.subagent_type === 'string' ? input.subagent_type : undefined;
            (out.subagentListOpened ??= []).push({ id, label, agentType, background: input.run_in_background === true, launchedAtMs });
          }
        }
      }
    }
  }
}

/**
 * Extract tool results to bind a subagent to its transcript and to mark a
 * foreground one complete. A background launch's result comes straight back
 * (`isAsync`), so it binds but stays open until its task notification.
 */
function extractSubagentCompletions(content: unknown, toolUseResult: unknown, out: SummaryPartial): void {
  if (!Array.isArray(content)) return;
  const r = toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult) ? (toolUseResult as Record<string, unknown>) : {};
  const agentId = typeof r.agentId === 'string' && r.agentId ? r.agentId : undefined;
  const async = r.isAsync === true || r.status === 'async_launched';
  for (const block of content) {
    if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    if (agentId) (out.subagentListBound ??= []).push({ id: block.tool_use_id, agentId });
    if (!async) (out.subagentListClosed ??= []).push(block.tool_use_id);
  }
}

function closeTasks(out: SummaryPartial, text: string): void {
  const ids = finishedTaskIdsIn(text);
  if (ids.length === 0) return;
  (out.tasksClosed ??= []).push(...ids);
  // A background subagent's task id is its agent id.
  (out.subagentListClosed ??= []).push(...ids);
}

/**
 * Incrementally update subagent list: add opened subagents as 'working',
 * mark closed ones as 'done', cap the size, and return the updated list.
 */
function applySubagentChanges(
  prev: import('../shared/model').SubagentInfo[] | undefined,
  opened: SubagentLaunch[],
  closed: string[],
  bound: Array<{ id: string; agentId: string }> = [],
  reopened: Array<{ agentId: string; atMs?: number }> = [],
): import('../shared/model').SubagentInfo[] | undefined {
  const map = new Map((prev ?? []).map((s) => [s.id, s]));
  const now = Date.now();

  for (const item of opened) {
    map.set(item.id, {
      id: item.id,
      label: item.label,
      agentType: item.agentType,
      background: item.background || undefined,
      launchedAtMs: item.launchedAtMs,
      status: 'working' as const,
      lastActivityAt: now,
    });
  }

  for (const b of bound) {
    const existing = map.get(b.id);
    if (existing) map.set(b.id, { ...existing, agentId: b.agentId });
  }

  // A foreground result names the tool-use id; a task notification names the agent id.
  const byAgentId = new Map([...map.values()].filter((s) => s.agentId).map((s) => [s.agentId as string, s.id]));
  for (const closedId of closed) {
    const id = map.has(closedId) ? closedId : byAgentId.get(closedId);
    const existing = id ? map.get(id) : undefined;
    if (id && existing && existing.status === 'working') {
      map.set(id, { ...existing, status: 'done' as const, lastActivityAt: now });
    }
  }

  // After the closes: a chunk holds the completion that came first, then the message that revives it.
  for (const r of reopened) {
    const id = byAgentId.get(r.agentId);
    const existing = id ? map.get(id) : undefined;
    if (id && existing && existing.status === 'done') {
      map.set(id, { ...existing, status: 'working' as const, launchedAtMs: r.atMs ?? existing.launchedAtMs, lastActivityAt: now });
    }
  }

  const result = Array.from(map.values());
  if (result.length === 0) return undefined;

  // Cap the list size to prevent unbounded growth
  if (result.length > 100) {
    result.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    result.length = 100;
  }

  return result;
}

function timestampMs(ts: unknown): number | undefined {
  if (typeof ts !== 'string') return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

/** True for a `user` line that only carries tool results (mid-turn plumbing, not a prompt). */
function isToolResultOnly(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b: any) => b && typeof b === 'object' && b.type === 'tool_result')
  );
}

/** Head-chunk pass: only contributes a first-prompt fallback title (+ ids if still missing). */
export function parseHeadLines(lines: string[]): { firstUserText?: string; slug?: string; cwd?: string; gitBranch?: string } {
  const out: { firstUserText?: string; slug?: string; cwd?: string; gitBranch?: string } = {};
  for (const line of lines) {
    if (!line) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || obj.isSidechain === true) continue;
    if (out.slug === undefined && typeof obj.slug === 'string') out.slug = obj.slug;
    if (out.cwd === undefined && typeof obj.cwd === 'string') out.cwd = obj.cwd;
    if (out.gitBranch === undefined && typeof obj.gitBranch === 'string') out.gitBranch = obj.gitBranch;
    if (out.firstUserText === undefined && obj.type === 'user' && obj.isMeta !== true) {
      const text = extractUserText(obj.message?.content);
      if (text) out.firstUserText = text;
    }
    if (out.firstUserText !== undefined) break;
  }
  return out;
}

export function extractUserText(content: unknown): string | undefined {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('\n');
  }
  text = text
    .replace(/<[^>\n]{1,80}>/g, ' ') // strip caveat/system tag wrappers
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}

export function mergeSummaries(
  prev: TranscriptSummary | undefined,
  next: SummaryPartial,
  stat: {
    sizeBytes: number;
    mtimeMs: number;
    byteOffset: number;
    headReadDone?: boolean;
    startedAtMs?: number;
  },
): TranscriptSummary {
  // The reply text is cleared by a new prompt, so "unset in this chunk" only
  // means "keep the old one" when the chunk saw no prompt or reply at all.
  const sawTurnBoundary = next.lastMeaningful !== undefined;
  // Apply subagent list updates
  const subagentList = applySubagentChanges(prev?.subagentList, next.subagentListOpened ?? [], next.subagentListClosed ?? [], next.subagentListBound ?? [], next.subagentListReopened ?? []);
  // A revived subagent is background work again, so the turn is not Done while it runs.
  const revived: BackgroundTaskRef[] = [];
  for (const r of next.subagentListReopened ?? []) {
    const was = prev?.subagentList?.find((s) => s.agentId === r.agentId);
    const now = subagentList?.find((s) => s.agentId === r.agentId);
    if (now?.status === 'working' && (!was || was.status === 'done')) revived.push({ id: r.agentId, kind: 'subagent', launchedAtMs: r.atMs });
  }
  return {
    lastMeaningful: next.lastMeaningful ?? prev?.lastMeaningful,
    lastAssistantText: sawTurnBoundary ? next.lastAssistantText : prev?.lastAssistantText,
    model: next.model ?? prev?.model,
    aiTitle: next.aiTitle ?? prev?.aiTitle,
    lastPrompt: next.lastPrompt ?? prev?.lastPrompt,
    slug: next.slug ?? prev?.slug,
    cwd: next.cwd ?? prev?.cwd,
    gitBranch: next.gitBranch ?? prev?.gitBranch,
    prLink: next.prLink ?? prev?.prLink,
    lastResultError: next.lastResultError ?? prev?.lastResultError,
    backgroundTasks: applyTaskChanges(prev?.backgroundTasks, [...(next.tasksOpened ?? []), ...revived], next.tasksClosed ?? []),
    subagentList,
    // Folded separately by `readTranscriptSummary` (it needs the previous state).
    turn: prev?.turn,
    firstUserText: prev?.firstUserText,
    headReadDone: stat.headReadDone ?? prev?.headReadDone ?? false,
    byteOffset: stat.byteOffset,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.sizeBytes,
    // Constant for the life of the file, so an earlier reading is as good as a
    // new one — and keeping it means a filesystem that answers erratically
    // cannot make the Age column flicker.
    startedAtMs: prev?.startedAtMs ?? stat.startedAtMs,
  };
}

/**
 * The file's creation time, or undefined when it does not have a usable one.
 * A `birthtimeMs` of 0 means "not recorded"; one later than the mtime means the
 * filesystem is guessing, and a guess about the future is not a start time.
 */
export function birthTime(stat: { birthtimeMs: number; mtimeMs: number }): number | undefined {
  if (!(stat.birthtimeMs > 0)) return undefined;
  return stat.birthtimeMs <= stat.mtimeMs + 1000 ? stat.birthtimeMs : undefined;
}

/** Read bytes [start, end) of a file. Returns undefined on any fs error (e.g. ENOENT mid-read). */
export async function readRange(filePath: string, start: number, end: number): Promise<Buffer | undefined> {
  if (end <= start) return Buffer.alloc(0);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const length = end - start;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return bytesRead === length ? buf : buf.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface ReadOptions {
  tailChunkBytes?: number;
  headChunkBytes?: number;
  /** Fetch the head-chunk fallback title if no better title source is known yet. */
  needTitle?: boolean;
}

/**
 * Produce/refresh a summary for a transcript file. Returns `prev` untouched
 * when size+mtime are unchanged (the cheap poll path) and `undefined` when
 * the file is gone.
 */
export async function readTranscriptSummary(
  filePath: string,
  prev?: TranscriptSummary,
  opts?: ReadOptions,
): Promise<TranscriptSummary | undefined> {
  const tailChunk = opts?.tailChunkBytes ?? TAIL_CHUNK_BYTES;
  const headChunk = opts?.headChunkBytes ?? HEAD_CHUNK_BYTES;

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return undefined;
  }
  const size = stat.size;
  const mtimeMs = stat.mtimeMs;

  if (prev && size === prev.sizeBytes && mtimeMs === prev.mtimeMs) return prev;

  const rewritten = prev !== undefined && size < prev.byteOffset;
  const base = rewritten ? undefined : prev;

  let partial: SummaryPartial = {};
  let byteOffset: number;
  let coveredHead = false;
  let turn = base?.turn;

  if (base && size > base.byteOffset && size - base.byteOffset <= tailChunk) {
    // Incremental: read only the appended bytes; offset is a line boundary.
    const buf = await readRange(filePath, base.byteOffset, size);
    if (buf === undefined) return undefined;
    const { lines, endOffset } = splitCompleteLines(buf, false);
    partial = parseSummaryLines(lines);
    // A summary from before turn facts existed starts not knowing the turn's start.
    turn = reduceTurnLines(base.turn ?? createTurnState(false), lines);
    byteOffset = base.byteOffset + endOffset;
  } else if (base && size === base.byteOffset) {
    // mtime changed but nothing appended (touch) — just refresh stat fields.
    byteOffset = base.byteOffset;
  } else {
    // Fresh tail read (first look, or gap larger than a chunk, or rewrite).
    let readStart = Math.max(0, size - tailChunk);
    let buf = await readRange(filePath, readStart, size);
    if (buf === undefined) return undefined;
    let split = splitCompleteLines(buf, readStart > 0);
    if (split.lines.length === 0 && readStart > 0 && size > tailChunk) {
      // Huge single line — one bigger retry, then give up and let mtime drive status.
      readStart = Math.max(0, size - MAX_CHUNK_BYTES);
      buf = await readRange(filePath, readStart, size);
      if (buf === undefined) return undefined;
      split = splitCompleteLines(buf, readStart > 0);
    }
    partial = parseSummaryLines(split.lines);
    // Read from the top, the first turn's start is seen; from mid-file it is not until a prompt is.
    turn = reduceTurnLines(createTurnState(readStart === 0), split.lines);
    byteOffset = readStart + split.endOffset;
    coveredHead = readStart === 0;
  }

  let summary = mergeSummaries(base, partial, {
    sizeBytes: size,
    mtimeMs,
    byteOffset,
    headReadDone: coveredHead ? true : undefined,
    startedAtMs: birthTime(stat),
  });
  summary.turn = turn;

  // Head fallback for a title, at most once per file.
  if (
    opts?.needTitle &&
    !summary.headReadDone &&
    summary.aiTitle === undefined &&
    summary.slug === undefined &&
    summary.firstUserText === undefined
  ) {
    const buf = await readRange(filePath, 0, Math.min(size, headChunk));
    if (buf !== undefined) {
      const { lines } = splitCompleteLines(buf, false);
      const head = parseHeadLines(lines);
      summary = {
        ...summary,
        firstUserText: head.firstUserText,
        slug: summary.slug ?? head.slug,
        cwd: summary.cwd ?? head.cwd,
        gitBranch: summary.gitBranch ?? head.gitBranch,
      };
    }
    summary.headReadDone = true; // never repeat, even on failure
  }

  return summary;
}
