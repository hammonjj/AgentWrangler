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
  };
}

/**
 * Whether the file is there and cannot be read. It is kept aside, and the caller
 * must then treat everything waiting as possibly sent already. Call before
 * opening the storage.
 */
export function keepCorruptDispatches(file: string, log: (line: string) => void, now: () => number = Date.now): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  try {
    const doc = JSON.parse(text) as Record<string, { dispatches?: unknown } | undefined> | null;
    const held = doc?.[DISPATCH_KEY];
    if (doc && typeof doc === 'object' && (held === undefined || Array.isArray(held.dispatches))) return false;
  } catch {
    // Not JSON.
  }
  const aside = `${file}.corrupt-${now()}`;
  try {
    fs.renameSync(file, aside);
    log(`agent wake: ${file} could not be read; kept as ${aside}`);
  } catch (error) {
    log(`agent wake: ${file} could not be read, nor set aside: ${String(error)}`);
  }
  return true;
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
