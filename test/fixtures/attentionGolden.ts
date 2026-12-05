/**
 * The golden attention stream (#202; `docs/plans/triage-inbox.md` §8.1): a fixed, synthetic
 * record stream covering every v1 kind, whose v1 report (text and `--json`) is checked in under
 * `fixtures/attention-golden/`. The expected files were produced by the v1 report code as #201
 * shipped it; they change only when the plan changes on purpose.
 *
 * Made-up ids and project names only. Deterministic: no clock, no randomness.
 */
import type { AttentionRecord } from '../../src/shared/attention';

const MIN = 60_000;
/** 2026-11-02 08:00 UTC. */
export const GOLDEN_T0 = Date.UTC(2026, 10, 2, 8);
export const GOLDEN_WINDOW = { since: GOLDEN_T0, until: GOLDEN_T0 + 3 * 24 * 60 * MIN };

type Body<R> = R extends unknown ? Omit<R, 'v' | 'id' | 'at'> : never;

const KEYS = [
  'claude:00000000-0000-4000-8000-00000000000a',
  'claude:00000000-0000-4000-8000-00000000000b',
  'claude:00000000-0000-4000-8000-00000000000c',
  'codex:00000000-0000-4000-8000-00000000000d',
  'claude:00000000-0000-4000-8000-00000000000e',
] as const;
const PROJECTS = ['alpha', 'beta', 'gamma', 'alpha', 'beta'] as const;

/** The v1 stream: only the kinds #201 defined. */
export function goldenV1Stream(): AttentionRecord[] {
  const out: AttentionRecord[] = [];
  let seq = 0;
  const at = (min: number, body: Body<AttentionRecord>) => out.push({ v: 1, id: `g${(++seq).toString(36)}`, at: GOLDEN_T0 + min * MIN, ...body } as AttentionRecord);
  const who = (i: number) => ({ session: KEYS[i]!, project: PROJECTS[i]!, provider: KEYS[i]!.split(':')[0]! });
  const status = (min: number, i: number, from: string, to: string, idle?: 'question' | 'phrase' | 'request' | 'empty' | 'failed' | 'none' | 'unknown') =>
    at(min, { ...who(i), kind: 'status.changed', from, to, source: i === 3 ? 'inference' : 'hooks', ...(idle ? { idle } : {}) });
  const open = (min: number, i: number, via: 'row' | 'notification' | 'keyboard' | 'deeplink' | 'auto-ask' | 'other', client: 'loopback' | 'lan' | 'relay' = 'loopback') =>
    at(min, { ...who(i), client, kind: 'pane.opened', via });
  const left = (min: number, i: number, visibleMs: number, replied: boolean, client: 'loopback' | 'lan' | 'relay' = 'loopback') =>
    at(min, { ...who(i), client, kind: 'pane.left', visibleMs, scrolledToEnd: visibleMs > 20_000, replied });
  const sample = (min: number, live: number, busy: number, waiting: number, done: number, permission = 0) =>
    at(min, { client: 'daemon', kind: 'load.sample', live, busy, permission, question: 0, plan: 0, waiting, done, stuck: 0, paused: 0, attention: waiting + permission });

  for (let day = 0; day < 3; day++) {
    const d = day * 24 * 60;
    at(d, { client: 'loopback', kind: 'tab.visibility', state: 'visible', route: 'sessions' });
    at(d + 3, { client: 'loopback', kind: 'feature.used', feature: day === 1 ? 'route.missions' : 'route.sessions', via: 'route' });
    at(d + 300, { client: 'cli', kind: 'feature.used', feature: 'cli.status', via: 'cli' });
    for (let i = 0; i < 5; i++) {
      if (day === 0) at(d + 1 + i, { ...who(i), kind: 'session.lifecycle', action: 'started', where: i === 3 ? 'aw' : i % 2 ? 'terminal' : 'editor' });
      status(d + 2 + i, i, day === 0 ? 'waiting' : 'done', 'busy');
    }
    sample(d + 5, 5, 5, 0, 0);
    // Session a: done, notified, looked at from the notice, replied, round trip.
    status(d + 20, 0, 'busy', 'done', 'none');
    at(d + 20, { ...who(0), client: 'daemon', kind: 'notify.sent', notify: 'done', channel: 'tab' });
    at(d + 20, { ...who(0), client: 'daemon', kind: 'notify.sent', notify: 'done', channel: 'push' });
    at(d + 20, { ...who(0), client: 'daemon', kind: 'notify.sent', notify: 'done', channel: 'discord' });
    sample(d + 21, 5, 4, 0, 1);
    at(d + 26, { ...who(0), client: 'relay', kind: 'notify.clicked', nid: `g${day}` });
    open(d + 26, 0, 'notification', 'relay');
    at(d + 27, { ...who(0), client: 'relay', kind: 'compose.sent', queued: false, hadAttachment: day === 1 });
    left(d + 28, 0, 95_000, true, 'relay');
    status(d + 28, 0, 'done', 'busy');
    status(d + 60, 0, 'busy', 'done', 'none');
    // Session b: a permission ask, answered from the row, then waiting on a question.
    status(d + 30, 1, 'busy', 'blocked');
    at(d + 30, { ...who(1), kind: 'ask.opened', ask: 'permission', askId: `p-${day}` });
    sample(d + 31, 5, 3, 0, 1, 1);
    at(d + 31, { ...who(1), client: 'loopback', kind: 'ask.answered', ask: 'permission', askId: `p-${day}`, answer: day === 2 ? 'always' : 'allow', latencyMs: 40_000 + day * 1000 });
    status(d + 31, 1, 'blocked', 'busy');
    status(d + 45, 1, 'busy', 'waiting', day === 1 ? 'phrase' : 'question');
    at(d + 45, { ...who(1), client: 'daemon', kind: 'notify.sent', notify: 'waiting', channel: 'tab' });
    open(d + 50 + day * 30, 1, day === 0 ? 'row' : 'keyboard');
    left(d + 50 + day * 30, 1, 6_000, false);
    // Session c: done and left sitting for hours; one quick glance much later.
    status(d + 40, 2, 'busy', 'done', 'none');
    sample(d + 41, 5, 2, 1, 2);
    open(d + 200, 2, 'row');
    left(d + 200, 2, 3_000, false);
    // Session d (Codex, inferred): a question ask settled outside.
    status(d + 70, 3, 'busy', 'blocked');
    at(d + 70, { ...who(3), kind: 'ask.opened', ask: 'question', askId: `q-${day}` });
    at(d + 75, { ...who(3), kind: 'ask.answered', ask: 'question', askId: `q-${day}`, outside: true, latencyMs: 300_000 });
    status(d + 75, 3, 'blocked', 'busy');
    status(d + 90, 3, 'busy', 'done', 'none');
    // Session e: waiting (empty), seen live while on screen, then picked up quickly.
    open(d + 100, 4, 'deeplink', 'lan');
    status(d + 101, 4, 'busy', 'waiting', day === 2 ? 'failed' : 'empty');
    left(d + 104, 4, 180_000, true, 'lan');
    status(d + 104, 4, 'waiting', 'busy');
    status(d + 130, 4, 'busy', 'done', 'none');
    at(d + 130, { ...who(4), client: 'daemon', kind: 'notify.sent', notify: 'done', channel: 'push' });
    sample(d + 131, 5, 0, 1, 4);
    at(d + 140, { client: 'loopback', kind: 'tab.visibility', state: 'hidden', route: 'sessions' });
    open(d + 150, 4, 'auto-ask');
    left(d + 151, 4, 12_000, false);
    // Load samples through the evening, then a downtime gap (the Mac asleep): no records.
    for (let m = 160; m <= 600; m += 10) sample(d + m, 5, day === 1 && m < 300 ? 1 : 0, 1, 4);
    at(d + 610, { client: 'loopback', kind: 'tab.visibility', state: 'visible', route: 'conversation' });
  }
  // The end: one archived, one closed, one ended.
  at(3 * 24 * 60 - 60, { ...who(2), kind: 'session.lifecycle', action: 'archived' });
  at(3 * 24 * 60 - 50, { ...who(0), client: 'loopback', kind: 'session.lifecycle', action: 'closed', how: 'x' });
  status(3 * 24 * 60 - 40, 4, 'done', 'ended');
  at(3 * 24 * 60 - 40, { ...who(4), kind: 'session.lifecycle', action: 'ended' });
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Records of the kinds added after v1 (#202 on), mixed into the v1 stream: the v1 report must
 * not move for them.
 */
export function goldenLaterRecords(): AttentionRecord[] {
  const out: AttentionRecord[] = [];
  let seq = 0;
  const at = (min: number, body: Body<AttentionRecord>) => out.push({ v: 1, id: `n${(++seq).toString(36)}`, at: GOLDEN_T0 + min * MIN, ...body } as AttentionRecord);
  for (let day = 0; day < 3; day++) {
    const d = day * 24 * 60;
    at(d, { client: 'daemon', kind: 'presence', state: 'active' });
    at(d + 35, { client: 'daemon', kind: 'presence', state: 'idle' });
    at(d + 70, { client: 'daemon', kind: 'presence', state: 'away' });
    at(d + 100, { client: 'daemon', kind: 'presence', state: 'active' });
    at(d + 620, { client: 'daemon', kind: 'presence', state: 'asleep' });
    // A downtime gap in v1 stays a gap: these must not fill it.
    for (let m = 700; m < 1400; m += 60) at(d + m, { session: KEYS[2]!, project: 'gamma', provider: 'claude', kind: 'prompt.submitted', where: 'outside' });
    at(d + 2, { session: KEYS[0]!, project: 'alpha', provider: 'claude', kind: 'prompt.submitted', where: 'aw' });
    at(d + 28, { session: 'claude:00000000-0000-4000-8000-0000000000ff', provider: 'claude', kind: 'prompt.submitted', where: 'outside' });
    // #211: held-back notices and mutes are new kinds; v1 never reads them.
    at(d + 30, { session: KEYS[0]!, project: 'alpha', provider: 'claude', client: 'daemon', kind: 'notify.suppressed', reason: 'stale-wait' });
    at(d + 31, { client: 'loopback', kind: 'notify.muted', ms: 60 * MIN });
    at(d + 32, { client: 'daemon', kind: 'notify.suppressed', reason: 'muted' });
    // #209: the Inbox flow and where actions happen are new kinds too.
    at(d + 33, { session: KEYS[0]!, project: 'alpha', provider: 'claude', client: 'loopback', kind: 'session.read', read: 'reviewed', by: 'key' });
    at(d + 33, { session: KEYS[1]!, project: 'beta', provider: 'claude', client: 'loopback', kind: 'inbox.next', via: 'after-review', target: 'turn' });
    at(d + 34, { session: KEYS[1]!, project: 'beta', provider: 'claude', client: 'loopback', kind: 'inbox.action', action: 'allow', where: 'key' });
    at(d + 34, { client: 'loopback', kind: 'inbox.next', via: 'key', target: 'none' });
    // #211: a digest is a `notify.sent` of a kind v1 never had; neither it nor a tap on it
    // may move v1's sent, by-channel or tapped figures.
    at(d + 36, { client: 'daemon', kind: 'notify.sent', notify: 'done', channel: 'tab', group: `digest-${day}`, digestOf: 2 });
    at(d + 37, { client: 'loopback', kind: 'notify.clicked', nid: `digest-${day}` });
  }
  return out;
}
