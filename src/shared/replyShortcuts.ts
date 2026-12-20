/**
 * One-click replies in the conversation pane (#231): the user's pinned reply
 * chips, and the buttons an agent offers with `aw offer` before it ends a turn.
 *
 * Pure, shared by the daemon and the browser bundle: no Node or DOM imports.
 * The daemon checks every shape here before it stores or acts on one, since a
 * browser and an `aw` caller are both clients it does not trust.
 */

// ---- Pinned reply chips ----

/** `settings.json` key holding the chips. Not in `SETTINGS`: a list, edited by its own block in Preferences. */
export const QUICK_REPLIES_KEY = 'conversation.quickReplies';

/**
 * A chip above the composer. Clicking it sends `text` as if it had been typed.
 * `when` limits it to the sessions whose folder it fits; absent, it shows everywhere.
 */
export interface QuickReply {
  label: string;
  text: string;
  when?: QuickReplyWhen;
}

export interface QuickReplyWhen {
  /** Paths relative to the session's folder that must all exist, e.g. `ProjectSettings/ProjectVersion.txt`. */
  projectHas?: string[];
  /** The session's folder must be a git checkout or worktree (`.git` exists). */
  git?: boolean;
}

/** What the pane gets: the chips that fit this session, in order. */
export interface QuickReplyView {
  label: string;
  text: string;
}

export const MAX_QUICK_REPLIES = 12;
export const MAX_REPLY_LABEL = 40;
export const MAX_REPLY_TEXT = 2000;
const MAX_PROJECT_HAS = 4;
const MAX_PROJECT_PATH = 200;

/** The chips a fresh install starts with: the replies typed most often. */
export const DEFAULT_QUICK_REPLIES: readonly QuickReply[] = Object.freeze([
  { label: 'Yes', text: 'yes' },
  { label: 'Open Unity', text: 'open unity to this', when: { projectHas: ['ProjectSettings/ProjectVersion.txt'] } },
  { label: 'Merge to main', text: 'merge to main and update local', when: { git: true } },
]);

/** A relative path that stays inside the session's folder: no leading `/` or `~`, no `..`. */
function safeRelativePath(p: unknown): p is string {
  if (typeof p !== 'string') return false;
  const t = p.trim();
  if (t === '' || t.length > MAX_PROJECT_PATH) return false;
  if (t.startsWith('/') || t.startsWith('~') || t.includes('\\') || t.includes('\0')) return false;
  return !t.split('/').some((part) => part === '..');
}

function quickReplyOf(raw: unknown): QuickReply | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.label !== 'string' || typeof r.text !== 'string') return undefined;
  const label = r.label.trim();
  const text = r.text.trim();
  if (!label || !text || label.length > MAX_REPLY_LABEL || text.length > MAX_REPLY_TEXT) return undefined;
  const out: QuickReply = { label, text };
  if (r.when !== undefined) {
    if (!r.when || typeof r.when !== 'object' || Array.isArray(r.when)) return undefined;
    const w = r.when as Record<string, unknown>;
    const when: QuickReplyWhen = {};
    if (w.projectHas !== undefined) {
      if (!Array.isArray(w.projectHas) || w.projectHas.length > MAX_PROJECT_HAS || !w.projectHas.every(safeRelativePath)) return undefined;
      const paths = (w.projectHas as string[]).map((p) => p.trim());
      if (paths.length > 0) when.projectHas = paths;
    }
    if (w.git !== undefined) {
      if (typeof w.git !== 'boolean') return undefined;
      if (w.git) when.git = true;
    }
    if (when.projectHas || when.git) out.when = when;
  }
  return out;
}

/**
 * The stored list, checked. Nothing stored yet means the defaults; a stored
 * list keeps only its valid entries (an empty list is a real choice: no chips).
 */
export function quickRepliesOf(raw: unknown): QuickReply[] {
  if (raw === undefined || raw === null) return DEFAULT_QUICK_REPLIES.map((r) => ({ ...r }));
  if (!Array.isArray(raw)) return DEFAULT_QUICK_REPLIES.map((r) => ({ ...r }));
  const out: QuickReply[] = [];
  for (const item of raw) {
    const r = quickReplyOf(item);
    if (r) out.push(r);
    if (out.length >= MAX_QUICK_REPLIES) break;
  }
  return out;
}

/**
 * A list a page asks to store, checked strictly: one bad entry refuses the
 * whole write, so what is saved is exactly what the page showed.
 */
export function quickRepliesChange(raw: unknown): QuickReply[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_QUICK_REPLIES) return undefined;
  const out: QuickReply[] = [];
  for (const item of raw) {
    const r = quickReplyOf(item);
    if (!r) return undefined;
    out.push(r);
  }
  return out;
}

/** The chips that fit a session's folder. `exists` is asked about paths under `cwd` only. */
export function applicableQuickReplies(list: readonly QuickReply[], cwd: string | undefined, exists: (relative: string) => boolean): QuickReplyView[] {
  const out: QuickReplyView[] = [];
  for (const r of list) {
    const w = r.when;
    if (w) {
      if (!cwd) continue;
      if (w.git && !exists('.git')) continue;
      if (w.projectHas && !w.projectHas.every((p) => exists(p))) continue;
    }
    out.push({ label: r.label, text: r.text });
  }
  return out;
}

/** The paths a list needs checked, so the host stats each once. */
export function quickReplyProbes(list: readonly QuickReply[]): string[] {
  const set = new Set<string>();
  for (const r of list) {
    if (r.when?.git) set.add('.git');
    for (const p of r.when?.projectHas ?? []) set.add(p);
  }
  return [...set];
}

// ---- Agent-offered buttons (`aw offer`) ----

/**
 * - `reply`: sends `value` to the session, as a chip does.
 * - `url`: opens `value` (http or https) in the browser that clicked.
 * - `run`: runs `value` as a shell command on the Mac, in the session's folder.
 */
export type OfferKind = 'reply' | 'url' | 'run';
export const OFFER_KINDS: readonly OfferKind[] = ['reply', 'url', 'run'];

export interface OfferSpec {
  kind: OfferKind;
  label: string;
  value: string;
}

/** One button, as the pane gets it. `value` is shown (a command is never run unseen); only a `run`'s `id` comes back. */
export interface OfferView extends OfferSpec {
  id: string;
}

export const MAX_OFFERS = 8;
export const MAX_OFFER_LABEL = 40;
export const MAX_OFFER_URL = 2048;
export const MAX_OFFER_COMMAND = 2048;

/** `Label=value`, split at the first `=`; both sides required. A value may hold more `=`. */
export function parseOfferArg(arg: string): { label: string; value: string } | undefined {
  const at = arg.indexOf('=');
  if (at <= 0) return undefined;
  const label = arg.slice(0, at).trim();
  const value = arg.slice(at + 1).trim();
  if (!label || !value) return undefined;
  return { label, value };
}

/** A list of offers, checked: the first problem refuses the whole list, with a sentence for the agent. */
export function offerSpecsOf(raw: unknown): { ok: true; offers: OfferSpec[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'offers must be a list' };
  if (raw.length > MAX_OFFERS) return { ok: false, error: `at most ${MAX_OFFERS} offers` };
  const offers: OfferSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, error: 'each offer must be an object' };
    const o = item as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !OFFER_KINDS.includes(o.kind as OfferKind)) return { ok: false, error: 'kind must be reply, url or run' };
    if (typeof o.label !== 'string' || typeof o.value !== 'string') return { ok: false, error: 'label and value are required' };
    const kind = o.kind as OfferKind;
    const label = o.label.trim();
    const value = o.value.trim();
    if (!label || label.length > MAX_OFFER_LABEL) return { ok: false, error: `a label must be 1 to ${MAX_OFFER_LABEL} characters` };
    if (!value || value.includes('\0')) return { ok: false, error: `${label}: the value is empty` };
    if (kind === 'reply' && value.length > MAX_REPLY_TEXT) return { ok: false, error: `${label}: a reply is at most ${MAX_REPLY_TEXT} characters` };
    if (kind === 'url' && (value.length > MAX_OFFER_URL || !/^https?:\/\/[^\s]+$/i.test(value))) return { ok: false, error: `${label}: a url must start with http:// or https:// and have no spaces` };
    if (kind === 'run' && value.length > MAX_OFFER_COMMAND) return { ok: false, error: `${label}: a command is at most ${MAX_OFFER_COMMAND} characters` };
    offers.push({ kind, label, value });
  }
  return { ok: true, offers };
}
