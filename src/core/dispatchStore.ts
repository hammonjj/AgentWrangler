/**
 * What has been told, or is being told, to each durable agent (#247), with the
 * opt-outs and the counts the bounds are kept by. Its own file beside
 * `state.json`, written whole and synchronously, so a dispatch is on disk
 * before its message is handed over.
 */
import * as fs from 'node:fs';
import type { KeyValueStorage } from './keyValueStorage';
import { parseStoredDispatches, type Dispatch } from '../shared/dispatch';

export const DISPATCH_KEY = 'agentWrangler.agentWake';
/** Finished dispatches kept, for the record of which results were consumed. Unfinished ones are never dropped. */
export const MAX_FINISHED_DISPATCHES = 200;
const DAY_MS = 24 * 60 * 60_000;

export interface WakeDispatch extends Dispatch {
  /** The work items its events belong to. */
  workIds: string[];
  /** When the agent linked the target conversation: the ownership revision a send is fenced by. */
  ownerLinkedAt?: number;
  /** How the follow-up turn went, when the file said. */
  outcome?: string;
}

export interface WakeState {
  dispatches: WakeDispatch[];
  /** Agents with automatic follow-up switched off. */
  off: string[];
  /** When each automatic follow-up was sent, the last day's. */
  wakes: { agentId: string; at: number }[];
  /** Follow-ups in a row since the user last said something. */
  chain: Record<string, number>;
  /** When the dispatcher first ran. Nothing older wakes anyone by itself. */
  baselineAt?: number;
  /**
   * When an unreadable file was replaced. Opt-outs and counts went with it, so
   * every agent that existed then is held until the user turns it on.
   */
  lostAt?: number;
  /** What was waiting at `lostAt` has been marked as possibly sent. */
  marked?: boolean;
  /** Agents the user turned on again since `lostAt`. */
  released: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

export function parseWakeState(raw: unknown): WakeState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const stored = Array.isArray(r.dispatches) ? (r.dispatches as Record<string, unknown>[]) : [];
  return {
    dispatches: parseStoredDispatches(stored).map((d) => {
      const extra = stored.find((s) => s && s.id === d.id) ?? {};
      return {
        ...d,
        workIds: strings(extra.workIds),
        ...(typeof extra.ownerLinkedAt === 'number' ? { ownerLinkedAt: extra.ownerLinkedAt } : {}),
        ...(typeof extra.outcome === 'string' ? { outcome: extra.outcome } : {}),
      };
    }),
    off: strings(r.off),
    wakes: Array.isArray(r.wakes) ? (r.wakes as WakeState['wakes']).filter((w) => w && typeof w.agentId === 'string' && typeof w.at === 'number') : [],
    chain: r.chain && typeof r.chain === 'object' ? Object.fromEntries(Object.entries(r.chain).filter((e): e is [string, number] => typeof e[1] === 'number')) : {},
    ...(typeof r.baselineAt === 'number' ? { baselineAt: r.baselineAt } : {}),
    ...(typeof r.lostAt === 'number' ? { lostAt: r.lostAt } : {}),
    ...(r.marked === true ? { marked: true } : {}),
    released: strings(r.released),
  };
}

const isObject = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether the file holds a state that can be trusted whole. */
function readable(text: string): boolean {
  try {
    const doc = JSON.parse(text) as Record<string, unknown>;
    if (!isObject(doc)) return false;
    const held = doc[DISPATCH_KEY] as Record<string, unknown> | undefined;
    if (held === undefined) return true;
    if (!isObject(held) || !Array.isArray(held.dispatches)) return false;
    return (['off', 'wakes', 'released'] as const).every((k) => held[k] === undefined || Array.isArray(held[k])) && (held.chain === undefined || isObject(held.chain));
  } catch {
    return false;
  }
}

/**
 * Call before opening the storage. An unreadable file is copied aside and
 * replaced, in one rename, by a state that says it was lost, so that fact is
 * on disk before anything else happens. False when that cannot be done: the
 * caller must then send nothing.
 */
export function recoverDispatches(file: string, log: (line: string) => void, now: () => number = Date.now): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    log(`agent wake: ${file} could not be read: ${String(error)}`);
    return false;
  }
  if (readable(text)) return true;
  const at = now();
  const aside = `${file}.corrupt-${at}`;
  try {
    fs.copyFileSync(file, aside);
    const next = `${file}.next`;
    fs.writeFileSync(next, JSON.stringify({ [DISPATCH_KEY]: { dispatches: [], off: [], wakes: [], chain: {}, released: [], lostAt: at } }), { mode: 0o600 });
    fs.renameSync(next, file);
    log(`agent wake: ${file} could not be read; kept as ${aside}, and follow-up is held until turned on again`);
    return true;
  } catch (error) {
    log(`agent wake: ${file} could not be read, nor replaced: ${String(error)}`);
    return false;
  }
}

export class DispatchStore {
  constructor(
    private storage: KeyValueStorage,
    private now: () => number = Date.now,
  ) {}

  read(): WakeState {
    return parseWakeState(this.storage.get<unknown>(DISPATCH_KEY, undefined));
  }

  /** Change freshly read state and write it. Throws if it cannot be written, so nothing is then sent. */
  update(change: (state: WakeState) => void): WakeState {
    const state = this.read();
    change(state);
    const finished = state.dispatches.filter((d) => d.state === 'consumed' || d.state === 'dropped');
    const old = new Set(finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_DISPATCHES)));
    state.dispatches = state.dispatches.filter((d) => !old.has(d));
    state.wakes = state.wakes.filter((w) => w.at > this.now() - DAY_MS);
    void this.storage.update(DISPATCH_KEY, state);
    return state;
  }
}
