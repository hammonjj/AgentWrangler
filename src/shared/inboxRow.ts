/**
 * What an Inbox row says beyond its title (#207, `docs/plans/triage-inbox.md` §5.1): the summary
 * line, the evidence line, which inline ask buttons it carries, the running row's progress, the
 * row tooltip, and when hovering over a row counts as a peek (`row.peek`).
 *
 * Everything here is computed on display from the session snapshot (S5's `turnDigest`, the
 * pending ask the daemon already holds, the usage figure). It holds reply text, commands and
 * file names, so nothing here is ever logged or written to an attention record: the records
 * carry only the enums and durations below.
 *
 * Pure: no Node and no DOM. `webview/dashboard/inbox.ts` draws it.
 */
import { askLine, workingElapsedMs, type AgentSession } from './model';
import { formatUsd } from './sessionUsage';
import type { InboxGroup } from './inbox';
import type { RowPeekHow } from './attention';

/** What a row's summary and buttons read off a session. */
export type InboxRowSession = Pick<AgentSession, 'status'> &
  Partial<
    Pick<
      AgentSession,
      'blockedReason' | 'blockedAsk' | 'pendingQuestion' | 'pendingPlan' | 'permissionRequestId' | 'alwaysAllow' | 'turnDigest' | 'usage' | 'progress'
    >
  >;

/** The longest summary sent to the page. CSS clamps it to one line (two when narrow); the tooltip shows this much. */
export const SUMMARY_MAX = 300;

function oneLine(text: string | undefined, max = SUMMARY_MAX): string | undefined {
  const flat = text?.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Which kind of ask a session holds, or undefined. A runner's question or plan wins over the bare `blocked`. */
export type InboxAskKind = 'permission' | 'question' | 'plan';

export function inboxAskKind(s: InboxRowSession): InboxAskKind | undefined {
  if (s.pendingPlan) return 'plan';
  if (s.pendingQuestion) return 'question';
  if (s.status === 'blocked') return 'permission';
  return undefined;
}

/** The first line of a plan that has words in it, without its markdown heading marks. */
function planHeadline(plan: string): string | undefined {
  for (const line of plan.split('\n')) {
    const text = line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '').replace(/[*_`]/g, '').trim();
    if (text) return text;
  }
  return undefined;
}

/**
 * The row's second line (§5.1). An ask says what it asks: `Permission · Bash: <command>`, the
 * question in quotes, or the plan's first line. A finished turn says the first sentence of the
 * agent's last reply. Running rows have none (they are one compact line).
 */
export function inboxSummary(s: InboxRowSession, group: InboxGroup): string | undefined {
  if (group === 'running') return undefined;
  const ask = inboxAskKind(s);
  // An ask says what it asks wherever it is drawn (a snoozed question too).
  if (ask) {
    if (ask === 'plan') {
      const head = oneLine(planHeadline(s.pendingPlan!.plan));
      return head ? `Plan · ${head}` : 'Plan to approve';
    }
    if (ask === 'question') {
      const q = oneLine(s.pendingQuestion!.questions[0]?.question);
      return q ? `Question · "${q}"` : 'Question';
    }
    const tool = s.blockedReason ?? 'permission';
    const a = s.blockedAsk;
    // The command itself when it is one (that is what Allow runs); else Claude's description, else the subject.
    const what = oneLine(a?.isCommand ? (a.body ?? a.summary) : (a?.summary ?? a?.body)) ?? oneLine(askLine(a));
    return what ? `Permission · ${tool}: ${what}` : `Permission · ${tool}`;
  }
  return oneLine(s.turnDigest?.leadSentence);
}

/** The evidence line's facts (§5.1). Shown nothing rather than a guess: a missing fact is absent. */
export interface InboxEvidence {
  /** `pass` / `fail`: the turn's last test-like command exited 0 / non-zero. `none`: no checks run. */
  tests: 'pass' | 'fail' | 'none';
  /** Files the turn changed, with lines when known. Absent when the turn was only partly read or changed nothing. */
  files?: { count: number; added?: number; removed?: number };
  /** The session's usage figure, as the table shows its cost (`$1.84`). */
  cost?: string;
}

/**
 * Evidence for a finished turn, or undefined when the session has no digest (nothing to say).
 * `✓ tests` only for a test-like command that ran in the turn and exited 0, `✗ tests` for a
 * non-zero exit, and *no checks run* otherwise, including when the exit status could not be
 * trusted (a piped run): the row never claims a pass it did not see.
 */
export function inboxEvidence(s: InboxRowSession): InboxEvidence | undefined {
  const d = s.turnDigest;
  if (!d) return undefined;
  const result = d.tests?.result;
  const tests = result === 'pass' || result === 'fail' ? result : 'none';
  const n = d.files?.length ?? 0;
  const files =
    n > 0
      ? { count: n, ...(d.added !== undefined ? { added: d.added } : {}), ...(d.removed !== undefined ? { removed: d.removed } : {}) }
      : undefined;
  const u = s.usage;
  const cost = u && u.costBasis !== 'none' && u.costUsd !== undefined ? formatUsd(u.costUsd) : undefined;
  return { tests, ...(files ? { files } : {}), ...(cost ? { cost } : {}) };
}

export function testsText(tests: InboxEvidence['tests']): string {
  return tests === 'pass' ? '✓ tests' : tests === 'fail' ? '✗ tests' : 'no checks run';
}

/** `6 files +142 −38`, `1 file`, or `3 files +12` when only one side is known. */
export function filesText(files: NonNullable<InboxEvidence['files']>): string {
  const lines = [files.added !== undefined ? `+${files.added}` : '', files.removed !== undefined ? `−${files.removed}` : ''].filter(Boolean).join(' ');
  return `${files.count} ${files.count === 1 ? 'file' : 'files'}${lines ? ` ${lines}` : ''}`;
}

/** The evidence as one line of text, for the tooltip (and the narrow pane, where the line is hidden). */
export function evidenceText(e: InboxEvidence): string {
  return [testsText(e.tests), e.files ? filesText(e.files) : '', e.cost ?? ''].filter(Boolean).join(' · ');
}

/** The row tooltip (§5.1): the title, then the full summary, then the evidence. */
export function inboxRowTooltip(title: string, s: InboxRowSession, group: InboxGroup): string {
  const summary = inboxSummary(s, group);
  const e = group === 'decision' || group === 'running' ? undefined : inboxEvidence(s);
  return [title, summary ?? '', e ? evidenceText(e) : ''].filter(Boolean).join('\n');
}

/** An inline ask button (§5.1). `open` is not an answer: it opens the conversation. */
export type InboxAskButton = 'allow' | 'deny' | 'always' | 'reply' | 'snooze' | 'open';

/**
 * Which buttons an ask row carries. A permission gets Allow / Deny (and *Always allow* when the
 * prompt suggested a rule) only while a decision can still land from here; otherwise only Open.
 * A question or plan gets Reply and Snooze.
 */
export function inboxAskButtons(s: InboxRowSession): InboxAskButton[] {
  const ask = inboxAskKind(s);
  if (!ask) return [];
  if (ask === 'permission') {
    if (s.permissionRequestId === undefined) return ['open'];
    return s.alwaysAllow ? ['allow', 'deny', 'always', 'open'] : ['allow', 'deny', 'open'];
  }
  return ['reply', 'snooze', 'open'];
}

/** How far through a running turn is against its ETA, 0–100, or undefined with no estimate. */
export function etaProgressPct(s: InboxRowSession, now: number): number | undefined {
  const p = s.progress;
  if (s.status !== 'busy' || !p?.pace) return undefined;
  return etaPct(workingElapsedMs(p, now), p.pace.p50Ms, p.pace.p90Ms);
}

/**
 * The bar's fill: the share of the typical (p50) turn spent, capped at 100. Past p50 it goes on
 * filling towards p90 from where it was, so the bar is never full before the ETA says late.
 */
export function etaPct(elapsedMs: number, p50Ms: number, p90Ms: number): number {
  if (!(p50Ms > 0)) return 0;
  if (elapsedMs <= p50Ms) return Math.round((elapsedMs / p50Ms) * 80);
  if (!(p90Ms > p50Ms) || elapsedMs >= p90Ms) return 100;
  return Math.round(80 + ((elapsedMs - p50Ms) / (p90Ms - p50Ms)) * 20);
}

// ---------------------------------------------------------------------------
// row.peek: did a glance at the row stand in for opening it?
// ---------------------------------------------------------------------------

/**
 * A pointer resting on a row for at least this long is a peek. A mouse passing over the list on
 * its way somewhere else crosses a row in well under half a second, so 600 ms leaves those out.
 */
export const PEEK_MIN_MS = 600;
/** Rested this long, the browser has shown the row's tooltip: the peek is a `tooltip` one. */
export const PEEK_TOOLTIP_MS = 1500;
/** A pointer left on a row while the person is away is not a minutes-long read: `ms` is capped. */
export const PEEK_MAX_MS = 60_000;

/**
 * `hover`: rested on the row. `tooltip`: long enough to read its tooltip. `expand` is in the
 * record's vocabulary for the phone layout (S10), where there is no hover; nothing sends it yet.
 */
export type PeekHow = RowPeekHow;

/**
 * The `row.peek` a hover makes, or undefined when it is not one: too short (passing over), or
 * it ended by opening the row (that is an open, recorded as `pane.opened`).
 */
export function rowPeekOf(restMs: number, opened: boolean): { how: PeekHow; ms: number } | undefined {
  if (opened || !Number.isFinite(restMs) || restMs < PEEK_MIN_MS) return undefined;
  return { how: restMs >= PEEK_TOOLTIP_MS ? 'tooltip' : 'hover', ms: Math.min(Math.round(restMs), PEEK_MAX_MS) };
}

/**
 * Follows the pointer over Inbox rows by session key, not by element: the list is redrawn on
 * every snapshot, so the element under a resting pointer is replaced every few seconds while the
 * row it shows is the same. `over` on the same key continues the rest; another key ends it.
 */
export class RowPeekTracker {
  private cur?: { key: string; since: number };

  constructor(
    private readonly now: () => number,
    private readonly report: (key: string, how: PeekHow, ms: number) => void,
  ) {}

  /** The pointer is over the row for `key`. */
  over(key: string): void {
    if (this.cur?.key === key) return;
    this.end(false);
    this.cur = { key, since: this.now() };
  }

  /** The pointer left the rows (or the tab was hidden). */
  out(): void {
    this.end(false);
  }

  /** The row was opened, or acted on: not a peek, whatever the time. */
  opened(): void {
    this.end(true);
  }

  private end(opened: boolean): void {
    const cur = this.cur;
    this.cur = undefined;
    if (!cur) return;
    const peek = rowPeekOf(this.now() - cur.since, opened);
    if (peek) this.report(cur.key, peek.how, peek.ms);
  }
}
