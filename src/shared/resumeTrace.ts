/**
 * Cold-start and foreground-to-fresh timing (#239; `docs/mobile-latency-baseline.md`): what a tab
 * reports to the daemon about one launch or return.
 *
 * Everything here is an enum or a number. There is no field that can carry text, a path, a title, a
 * device id or a key, and `parseResumeReport` builds a new object from the fields it knows, so
 * whatever else a peer sends is dropped. No Node and no DOM: bundled into both ends.
 */
import { parseTraceId } from './trace';

/** A page load, a return to a page that was away, or a link that dropped while the user was looking. */
export const RESUME_KINDS = ['cold', 'resume', 'drop'] as const;
export type ResumeKind = (typeof RESUME_KINDS)[number];

/** `healthy`: the socket that was there answered. `reconnect`: a new one was needed. `connect`: a page load. */
export const RESUME_PATHS = ['healthy', 'reconnect', 'connect'] as const;
export type ResumePath = (typeof RESUME_PATHS)[number];

/** What the user is looking at, which decides what "fresh" has to arrive. */
export const RESUME_SURFACES = ['table', 'conversation', 'other'] as const;
export type ResumeSurface = (typeof RESUME_SURFACES)[number];

export const RESUME_TRIGGERS = ['load', 'visibilitychange', 'pageshow', 'focus', 'resume', 'online', 'closed'] as const;
export type ResumeTrigger = (typeof RESUME_TRIGGERS)[number];

/** Offsets from the start of the trace, in the order they usually happen. */
export const RESUME_STAGES = [
  'shellPaint',
  'relay.session',
  'probe.sent',
  'probe.ok',
  'probe.dead',
  'socket.closed',
  'ws.start',
  'relay.joined',
  'relay.connectSent',
  'relay.open',
  'ws.open',
  'assets',
  'hello',
  'sync.sent',
  'sync.reply',
  'data.recv',
  'fresh',
] as const;
export type ResumeStage = (typeof RESUME_STAGES)[number];

export type ResumeOutcome = 'fresh' | 'abandoned' | 'timeout';

export interface ResumeReport {
  cid: string;
  kind: ResumeKind;
  path: ResumePath;
  surface: ResumeSurface;
  form: 'phone' | 'desktop';
  /** Opened from the Home Screen or installed. */
  standalone: boolean;
  /** What the first paint showed: nothing, or data not yet confirmed current. */
  state: 'empty' | 'stale';
  outcome: ResumeOutcome;
  triggers: ResumeTrigger[];
  /** `cold` only: this build against the one this browser last loaded. */
  build?: 'same' | 'new' | 'first';
  /** `cold` only: where the workbench's files came from. `http` is a LAN or loopback page load. */
  assets?: 'cached' | 'fetched' | 'http';
  /** How long the page was away (wall clock). */
  awayMs?: number;
  /** How old the newest data from the daemon was at the start (wall clock). */
  ageMs?: number;
  /** The table's revision on this connection when it became fresh. */
  rev?: number;
  /** Time spent decrypting and inflating relay batches during the trace. */
  decodeMs?: number;
  stages: Partial<Record<ResumeStage, number>>;
}

/** Offsets past this are not believed (a page suspended mid-trace). */
export const RESUME_MAX_MS = 10 * 60 * 1000;
/** Ages can be long: a tab left overnight. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined => (list.includes(v as T) ? (v as T) : undefined);
const num = (v: unknown, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : undefined;

export function parseResumeReport(body: unknown): ResumeReport | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const m = body as Record<string, unknown>;
  const cid = parseTraceId(m.cid);
  const kind = oneOf(RESUME_KINDS, m.kind);
  const path = oneOf(RESUME_PATHS, m.path);
  const surface = oneOf(RESUME_SURFACES, m.surface);
  const form = oneOf(['phone', 'desktop'] as const, m.form);
  const state = oneOf(['empty', 'stale'] as const, m.state);
  const outcome = oneOf(['fresh', 'abandoned', 'timeout'] as const, m.outcome);
  if (!cid || !kind || !path || !surface || !form || !state || !outcome || typeof m.standalone !== 'boolean') return undefined;
  const triggers = Array.isArray(m.triggers)
    ? RESUME_TRIGGERS.filter((t) => (m.triggers as unknown[]).includes(t))
    : [];
  const stages: Partial<Record<ResumeStage, number>> = {};
  const raw = m.stages && typeof m.stages === 'object' ? (m.stages as Record<string, unknown>) : {};
  for (const stage of RESUME_STAGES) {
    const at = num(raw[stage], RESUME_MAX_MS);
    if (at !== undefined) stages[stage] = at;
  }
  const build = oneOf(['same', 'new', 'first'] as const, m.build);
  const assets = oneOf(['cached', 'fetched', 'http'] as const, m.assets);
  const awayMs = num(m.awayMs, MAX_AGE_MS);
  const ageMs = num(m.ageMs, MAX_AGE_MS);
  const rev = num(m.rev, Number.MAX_SAFE_INTEGER);
  const decodeMs = num(m.decodeMs, RESUME_MAX_MS);
  return {
    cid,
    kind,
    path,
    surface,
    form,
    standalone: m.standalone,
    state,
    outcome,
    triggers,
    ...(build ? { build } : {}),
    ...(assets ? { assets } : {}),
    ...(awayMs !== undefined ? { awayMs } : {}),
    ...(ageMs !== undefined ? { ageMs } : {}),
    ...(rev !== undefined ? { rev } : {}),
    ...(decodeMs !== undefined ? { decodeMs } : {}),
    stages,
  };
}
