/**
 * Stage marks from code that does not own the trace (#239): the relay loader and its connection,
 * which run before the workbench does and are built into a different bundle. Marks are kept on
 * `globalThis` until the webshim's `ResumeTrace` takes them, and handed to it directly after that.
 */
import type { ResumeStage } from '../../shared/resumeTrace';

export type BootMarkName = ResumeStage | 'assets.cached' | 'assets.fetched' | 'decode';

export interface BootMark {
  name: BootMarkName;
  /** `performance.now()`: the page's clock, from navigation start. */
  at: number;
  /** For `decode`: how long it took. */
  ms?: number;
}

/** A tab that never loads the workbench must not grow this. */
const MAX_HELD = 64;

interface Holder {
  agentWranglerMarks?: BootMark[];
  agentWranglerMarkSink?: (mark: BootMark) => void;
}

export function bootMark(name: BootMarkName, ms?: number): void {
  const g = globalThis as Holder;
  const mark: BootMark = { name, at: performance.now(), ...(ms !== undefined ? { ms } : {}) };
  if (g.agentWranglerMarkSink) return g.agentWranglerMarkSink(mark);
  const held = (g.agentWranglerMarks ??= []);
  if (held.length < MAX_HELD) held.push(mark);
}

/** Take what was held, and everything from now on. */
export function takeBootMarks(sink: (mark: BootMark) => void): void {
  const g = globalThis as Holder;
  const held = g.agentWranglerMarks ?? [];
  g.agentWranglerMarks = [];
  g.agentWranglerMarkSink = sink;
  for (const mark of held) sink(mark);
}
