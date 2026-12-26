/**
 * Client freshness (#241): when a page may say Live, what it refuses until
 * then, and the daemon's epoch and revisions.
 */
import { describe, expect, it } from 'vitest';
import { SnapshotCoalescer } from '../src/core/web/browserConnections';
import { SyncBook } from '../src/core/web/syncBook';
import { ageLabel, freshnessLabel, guardedScope, supersedes } from '../src/shared/freshness';
import { parseShellToHost } from '../src/shared/shellProtocol';
import { FreshnessTracker, PROBE_TIMEOUT_MS, TICK_GAP_MS, type Receipt } from '../src/webview/common/freshness';

/** A tracker on a clock the test moves. Probes are recorded, not sent. */
function page(ttlMs = 30_000) {
  let now = 1_000_000;
  let queued: Array<() => void> = [];
  const probes: string[] = [];
  const tracker: FreshnessTracker = new FreshnessTracker({
    wall: () => now,
    later: (run) => void queued.push(run),
    newCid: () => `c${probes.length}`,
    probe: (cid) => {
      probes.push(cid);
      tracker.probeSent(cid);
    },
    changed: () => undefined,
    ttlMs,
  });
  const run = () => {
    for (const q of queued.splice(0)) q();
  };
  return {
    tracker,
    probes,
    run,
    now: () => now,
    /** Time passes with timers running: a tick a second. */
    pass(ms: number) {
      for (let left = ms; left > 0; left -= 1_000) {
        now += Math.min(1_000, left);
        tracker.tick();
      }
    },
    /** The clock jumps with no tick in between. */
    jump: (ms: number) => void (now += ms),
    reply(patch: Partial<Receipt> = {}) {
      tracker.receipt({ cid: probes.at(-1)!, epoch: 'e1', rev: 1, pending: false, convRev: 0, ...patch });
    },
    state: () => tracker.view().state,
    /** A page that loaded and got its table. */
    loaded(rev = 1) {
      tracker.tick();
      tracker.connected('e1');
      run();
      tracker.snapshot(rev);
      this.reply({ rev });
    },
  };
}

describe('stamps', () => {
  it('lets the same or a newer revision, or another epoch, replace what is applied', () => {
    const applied = { epoch: 'a', revision: 5 };
    expect(supersedes(undefined, applied)).toBe(true);
    expect(supersedes(applied, { epoch: 'a', revision: 5 })).toBe(true);
    expect(supersedes(applied, { epoch: 'a', revision: 9 })).toBe(true);
    expect(supersedes(applied, { epoch: 'a', revision: 4 })).toBe(false);
    expect(supersedes(applied, { epoch: 'b', revision: 1 })).toBe(true);
  });

  it('keeps one revision for the same state, on any connection, and never goes down', () => {
    const book = new SyncBook('e1');
    const first = book.stamp('sessions', 'a');
    expect(book.stamp('sessions', 'a')).toBe(first);
    const second = book.stamp('sessions', 'b');
    expect(second).toBeGreaterThan(first);
    const third = book.stamp('sessions', 'a');
    expect(third).toBeGreaterThan(second);
    // Something with no digest is always taken as changed.
    expect(book.stamp('sessions', undefined)).toBeGreaterThan(third);
    expect(new SyncBook().epoch).not.toBe(new SyncBook().epoch);
  });

  it('gives the coalescer’s digest to whoever stamps the send', () => {
    const sent: Array<string | undefined> = [];
    const c = new SnapshotCoalescer((_e, _o, print) => sent.push(print), { snapshotIntervalMs: 0, hiddenSnapshotIntervalMs: 0 });
    c.push({ pane: 'dashboard', body: { type: 'snapshot', nowMs: 1 } });
    expect(sent[0]).toEqual(expect.any(String));
    c.dispose();
  });
});

describe('when a page says Live', () => {
  it('is loading until data arrives, and live once it does on a new socket', () => {
    const p = page();
    expect(p.state()).toBe('loading');
    expect(p.tracker.current('sessions')).toBe(false);
    p.tracker.connected('e1');
    expect(p.state()).toBe('loading');
    p.tracker.snapshot(1);
    expect(p.state()).toBe('live');
    expect(p.tracker.current('sessions')).toBe(true);
  });

  it('is offline with its age when the socket drops, and a new one is not live until it sends', () => {
    const p = page();
    p.loaded();
    const confirmed = p.now();
    p.pass(20_000);
    p.tracker.disconnected();
    expect(p.tracker.view()).toEqual({ state: 'offline', confirmedAt: expect.any(Number) });
    expect(p.tracker.view().confirmedAt).toBeGreaterThanOrEqual(confirmed);
    p.tracker.connected('e1');
    p.run();
    // The receipt answers first, naming nothing sent on this socket yet: not proof of the old table.
    p.reply({ rev: 0 });
    expect(p.state()).toBe('validating');
    p.tracker.snapshot(1);
    expect(p.state()).toBe('live');
  });

  it('confirms an unchanged table on a surviving socket only by an answer asked for after the return', () => {
    const p = page();
    p.loaded();
    const before = p.probes.at(-1)!;
    p.tracker.away();
    p.jump(60_000);
    // A table that was queued before the tab slept arrives now.
    p.tracker.snapshot(1);
    expect(p.state()).toBe('validating');
    p.tracker.back();
    p.run();
    p.tracker.snapshot(1);
    p.tracker.receipt({ cid: before, epoch: 'e1', rev: 1, pending: false });
    expect(p.state()).toBe('validating');
    p.reply({ rev: 1 });
    expect(p.state()).toBe('live');
  });

  it('waits for the newer table the answer names, however many revisions it skips', () => {
    const p = page();
    p.loaded();
    p.tracker.away();
    p.tracker.back();
    p.run();
    p.reply({ rev: 1, pending: true });
    expect(p.state()).toBe('validating');
    p.tracker.snapshot(1);
    expect(p.state()).toBe('validating');
    p.tracker.snapshot(7);
    expect(p.state()).toBe('live');
  });

  it('waits for a table sent but still on its way', () => {
    const p = page();
    p.loaded();
    p.tracker.away();
    p.tracker.back();
    p.run();
    p.reply({ rev: 3 });
    expect(p.state()).toBe('validating');
    p.tracker.snapshot(3);
    expect(p.state()).toBe('live');
  });

  it('refuses a table older than the one applied, until the daemon is another one', () => {
    const p = page();
    p.loaded(5);
    expect(p.tracker.snapshot(4)).toBe(false);
    expect(p.tracker.snapshot(5)).toBe(true);
    p.tracker.disconnected();
    p.tracker.connected('e1');
    expect(p.tracker.snapshot(4)).toBe(false);
    p.tracker.disconnected();
    p.tracker.connected('e2');
    p.run();
    // An answer from the old epoch counts for nothing.
    p.reply({ epoch: 'e1', rev: 0 });
    expect(p.tracker.snapshot(1)).toBe(true);
    expect(p.state()).toBe('live');
  });

  it('stops saying Live when an answer shows a table was missed on an open socket', () => {
    const p = page();
    p.loaded(2);
    p.pass(31_000);
    expect(p.probes).toHaveLength(2);
    expect(p.state()).toBe('live');
    p.reply({ rev: 4 });
    expect(p.state()).toBe('validating');
    expect(p.tracker.current('sessions')).toBe(false);
    p.tracker.snapshot(4);
    expect(p.state()).toBe('live');
  });

  it('goes offline when a quiet socket stops answering, and recovers when it answers', () => {
    const p = page();
    p.loaded();
    p.pass(31_000);
    p.pass(PROBE_TIMEOUT_MS + 1_000);
    expect(p.state()).toBe('offline');
    expect(p.tracker.current('sessions')).toBe(false);
    p.pass(6_000);
    p.reply({ rev: 1 });
    expect(p.state()).toBe('live');
  });

  it('does not ask while hidden, and asks once however many signals say it is back', () => {
    const p = page();
    p.loaded();
    const sent = p.probes.length;
    p.tracker.away();
    p.pass(120_000);
    expect(p.probes).toHaveLength(sent);
    p.tracker.back();
    p.tracker.back();
    p.tracker.back();
    p.run();
    p.tracker.request();
    expect(p.probes).toHaveLength(sent + 1);
  });

  it('doubts everything when timers were stopped without any event', () => {
    const p = page();
    p.loaded();
    p.jump(TICK_GAP_MS + 1_000);
    p.tracker.tick();
    expect(p.state()).toBe('validating');
    p.reply({ rev: 1 });
    expect(p.state()).toBe('live');
  });

  it('counts a conversation only once one has been shown, and needs its init again on a new socket', () => {
    const p = page();
    p.loaded();
    expect(p.tracker.current('conversation')).toBe(false);
    p.tracker.conversation(1, true);
    expect(p.tracker.current('conversation')).toBe(true);
    p.tracker.disconnected();
    p.tracker.connected('e1');
    p.tracker.snapshot(1);
    expect(p.state()).toBe('validating');
    // A patch before the init adds to a conversation this socket has not sent.
    p.tracker.conversation(1, false);
    expect(p.tracker.current('conversation')).toBe(false);
    p.tracker.conversation(2, true);
    expect(p.state()).toBe('live');
  });

  it('waits for conversation lines the answer says were sent', () => {
    const p = page();
    p.loaded();
    p.tracker.conversation(1, true);
    p.tracker.away();
    p.tracker.back();
    p.run();
    p.reply({ rev: 1, convRev: 3 });
    expect(p.tracker.current('sessions')).toBe(true);
    expect(p.tracker.current('conversation')).toBe(false);
    p.tracker.conversation(3, false);
    expect(p.state()).toBe('live');
  });

  it('needs only what is on screen, and asks again for a table that was held back', () => {
    const p = page();
    p.loaded();
    p.tracker.conversation(1, true);
    p.tracker.surface(false, true);
    expect(p.state()).toBe('live');
    expect(p.tracker.current('sessions')).toBe(false);
    p.tracker.surface(true, false);
    expect(p.state()).toBe('validating');
    p.run();
    p.reply({ rev: 1, convRev: 1 });
    expect(p.state()).toBe('live');
  });

  it('is live on a page with neither pane once the daemon answers', () => {
    const p = page();
    p.tracker.surface(false, false);
    p.tracker.connected('e1');
    p.run();
    expect(p.state()).toBe('validating');
    p.reply({ rev: 0 });
    expect(p.state()).toBe('live');
  });

  it('is offline while the browser says so', () => {
    const p = page();
    p.loaded();
    p.tracker.setOnline(false);
    expect(p.state()).toBe('offline');
    p.tracker.setOnline(true);
    expect(p.state()).toBe('validating');
  });
});

describe('what the indicator says', () => {
  it('ages on this device’s clock, and a clock that stepped back is not negative', () => {
    expect(ageLabel(-5_000)).toBe('just now');
    expect(ageLabel(27_000)).toBe('25 s ago');
    expect(ageLabel(125_000)).toBe('2 min ago');
    expect(ageLabel(2 * 3600_000)).toBe('2 h ago');
    expect(ageLabel(50 * 3600_000)).toBe('2 d ago');
    expect(freshnessLabel({ state: 'live', confirmedAt: 0 }, 60_000)).toEqual({ state: 'Live', age: '' });
    expect(freshnessLabel({ state: 'offline', confirmedAt: 0 }, 60_000)).toEqual({ state: 'Offline', age: 'confirmed 1 min ago' });
    expect(freshnessLabel({ state: 'loading' }, 1)).toEqual({ state: 'Loading…', age: '' });
  });
});

describe('what needs current state', () => {
  it('covers approvals and destructive actions, not reading or drafting', () => {
    for (const action of ['allow', 'deny', 'always', 'close', 'dismiss', 'pause']) {
      expect(guardedScope('dashboard', { type: 'action', action })).toBe('sessions');
    }
    for (const type of ['decide', 'answer', 'plan', 'interrupt', 'release']) {
      expect(guardedScope('conversation', { type })).toBe('conversation');
    }
    for (const action of ['rename', 'markReviewed', 'snooze', 'park', 'openInTab']) {
      expect(guardedScope('dashboard', { type: 'action', action })).toBeUndefined();
    }
    for (const type of ['ready', 'send', 'dictate', 'requestBlockText']) expect(guardedScope('conversation', { type })).toBeUndefined();
    expect(guardedScope('shell', { type: 'decide' })).toBeUndefined();
    expect(guardedScope('conversation', undefined)).toBeUndefined();
  });

  it('parses a probe that is not part of a trace', () => {
    expect(parseShellToHost({ type: 'freshnessProbe', cid: 'abcdefgh1234', quiet: true })).toEqual({ type: 'freshnessProbe', cid: 'abcdefgh1234', quiet: true });
    expect(parseShellToHost({ type: 'freshnessProbe', cid: 'abcdefgh1234', quiet: 'yes' })).toEqual({ type: 'freshnessProbe', cid: 'abcdefgh1234' });
  });
});
