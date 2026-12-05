/**
 * Does an agent's final message need an answer from the human?
 *
 * This is what separates "Waiting" from "Done". Nothing in Claude Code
 * marks the difference — a turn that ends with "which option?" and one that
 * ends with "all tests pass, nothing committed" both arrive as a plain `Stop`.
 * The only evidence is the text, so this is a heuristic and errs towards
 * `true`: a report wrongly filed under Waiting costs a glance, a question
 * wrongly filed under Done costs an agent sitting idle until someone notices.
 *
 * Pure, dependency-free: used by the Claude provider today and by any future
 * provider whose turn end carries the reply.
 */

import type { IdleReason } from '../shared/attention';
import { sentences, stripMarkdown } from '../shared/turnDigest';

/**
 * Phrases that ask for a decision without a question mark. Matched against the
 * tail of the message only, where a closing ask sits.
 */
const ASK_PHRASES =
  /\b(let me know|which (one|option|approach|do you|would you)|would you (like|prefer|rather)|do you want|should i\b|shall i\b|want me to|your call|up to you|awaiting your|waiting (for|on) (you|your)|before i (proceed|continue|go ahead)|tell me (which|whether|if)|say (which|the word)|reply (with|"|“))/i;

/** Imperative requests, only where a sentence/line begins so reports about a "select control" remain Done. */
const REQUEST_LINE =
  /(?:^|[.!?]\s+|\n)\s*[*_`>"'\-]*(?:(?:please\s+)?(?:choose|pick|select|provide|enter|send|share|confirm|decide|advise)|i need (?:you|your))\b/im;

/** A line that ends in a question mark, allowing trailing markdown/quote characters. */
const QUESTION_LINE = /\?[\s*_`)"'”’\]]*$/m;

/**
 * Strip parts that carry question marks without asking the reader anything:
 * fenced code, inline code, and URLs (query strings).
 */
function stripNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

/**
 * True when the message reads as a question or a request for a decision, and
 * for an empty/unknown message, where assuming the human is needed is the safe
 * default. Only the last two paragraphs are examined: a rhetorical "why did
 * this fail?" in the middle of a report is exposition, not a request.
 */
export function needsReply(text: string | undefined): boolean {
  return needsReplyReason(text) !== undefined;
}

/**
 * Which rule makes the message need a reply (#201 records it, never the text): `empty` for no
 * message, `question` for a closing question mark, `phrase` for an asking phrase, `request` for
 * an imperative request. Undefined when none matched: the turn is Done.
 */
export function needsReplyReason(text: string | undefined): 'empty' | 'question' | 'phrase' | 'request' | undefined {
  if (text === undefined) return 'empty';
  const clean = stripNoise(text).trim();
  if (clean.length === 0) return 'empty';

  const paragraphs = clean
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const tail = paragraphs.slice(-2).join('\n');

  if (QUESTION_LINE.test(tail)) return 'question';
  if (ASK_PHRASES.test(tail)) return 'phrase';
  if (REQUEST_LINE.test(tail)) return 'request';
  return undefined;
}

/**
 * The sentence that makes the message need a reply (#206: the turn digest's
 * `ask`), markdown stripped and at most 300 characters. Undefined when nothing
 * asks, including an empty message: there is no question to show.
 */
export function askOf(text: string | undefined): string | undefined {
  const reason = needsReplyReason(text);
  if (reason === undefined || reason === 'empty' || text === undefined) return undefined;
  const paragraphs = stripNoise(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const lines = paragraphs.slice(-2).join('\n').split('\n');
  const rule = reason === 'question' ? QUESTION_LINE : reason === 'phrase' ? ASK_PHRASES : REQUEST_LINE;
  // The last line the rule matches, then the sentence in it that does.
  let hit: string | undefined;
  for (const line of lines) if (rule === REQUEST_LINE ? rule.test(`\n${line}`) : rule.test(line)) hit = line;
  if (hit === undefined) return undefined;
  const plain = stripMarkdown(hit);
  const parts = sentences(plain);
  const pick =
    reason === 'question'
      ? [...parts].reverse().find((s) => /\?["'”’)\]]*$/.test(s))
      : [...parts].reverse().find((s) => (rule === REQUEST_LINE ? rule.test(`\n${s}`) : rule.test(s)));
  const sentence = (pick ?? plain).trim();
  if (!sentence) return undefined;
  return sentence.length > 300 ? `${sentence.slice(0, 299).trimEnd()}…` : sentence;
}

/** Provider-neutral result of an idle turn: failures need review; completed reports may simply be done. */
export function finishedTurnStatus(
  text: string | undefined,
  outcome: 'completed' | 'failed' | 'interrupted' = 'completed',
): 'waiting' | 'done' {
  return finishedTurn(text, outcome).status;
}

/** `finishedTurnStatus` and why: the rule that filed it (`none` when nothing asked, so Done). */
export function finishedTurn(
  text: string | undefined,
  outcome: 'completed' | 'failed' | 'interrupted' = 'completed',
): { status: 'waiting' | 'done'; reason: IdleReason } {
  if (outcome !== 'completed') return { status: 'waiting', reason: 'failed' };
  const reason = needsReplyReason(text);
  return reason ? { status: 'waiting', reason } : { status: 'done', reason: 'none' };
}
