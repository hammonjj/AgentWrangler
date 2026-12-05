/**
 * Is the person around (#202; `docs/plans/triage-inbox.md` §8.2 `presence`)? Pure: the daemon's
 * `PresenceTracker` gathers the inputs (the Mac's HID idle time, which browser tabs are showing
 * the workbench) and writes a `presence` record when the answer changes. `asleep` is not decided
 * here: the sleep watcher reports it after the fact.
 *
 * No Node and no DOM.
 */
import type { AttentionClient, PresenceState } from './attention';

const MIN = 60_000;
/** No keyboard or mouse input at the Mac for this long: idle (§8.2). */
export const PRESENCE_IDLE_MS = 5 * MIN;
/** No input at the Mac and no tab showing for this long: away. */
export const PRESENCE_AWAY_MS = 30 * MIN;
/** A tab that said it was showing counts for this long after it last said anything. */
export const TAB_ACTIVE_MS = 15 * MIN;

export interface PresenceTab {
  client: AttentionClient;
  /** The tab's last visibility: visible or focused. */
  showing: boolean;
  /** When the tab last reported anything (ms epoch). */
  lastAt: number;
}

export interface PresenceInput {
  now: number;
  /** ms since the last keyboard or mouse input at the Mac; undefined when it cannot be read. */
  hidIdleMs: number | undefined;
  tabs: Iterable<PresenceTab>;
}

/**
 * `active` when someone touched the Mac in the last 5 minutes, or a tab elsewhere (a phone, a
 * LAN browser, the relay) is showing the workbench; `away` after 30 minutes of neither; `idle`
 * between. A loopback tab is on the Mac itself, so the HID idle time already says whether
 * anyone is at it: a focused window on an empty desk is not presence. Only when the idle time
 * cannot be read do loopback tabs count, and then there is no `away` (nothing to time it by).
 */
export function presenceOf(input: PresenceInput): Exclude<PresenceState, 'asleep'> {
  const hid = input.hidIdleMs;
  const tabShowing = [...input.tabs].some(
    (t) => t.showing && input.now - t.lastAt <= TAB_ACTIVE_MS && (hid === undefined || t.client !== 'loopback'),
  );
  if (tabShowing) return 'active';
  if (hid === undefined) return 'idle';
  if (hid < PRESENCE_IDLE_MS) return 'active';
  return hid >= PRESENCE_AWAY_MS ? 'away' : 'idle';
}

/**
 * The HID idle time out of `ioreg -c IOHIDSystem` output: `"HIDIdleTime" = <ns>`, in ms.
 * Undefined when there is none or it does not parse.
 */
export function parseHidIdleMs(text: string): number | undefined {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
  if (!m) return undefined;
  const ns = Number(m[1]);
  return Number.isFinite(ns) ? Math.floor(ns / 1e6) : undefined;
}
