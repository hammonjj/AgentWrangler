import { describe, expect, it } from 'vitest';
import {
  OWN_SEND_WINDOW_MS,
  PRUNE_AFTER_MS,
  READ_SETTLE_MS,
  READ_STATE_STORAGE_KEY,
  ReadStateService,
} from '../src/core/readStateService';
import { SessionStore, type StoreUpdate } from '../src/core/sessionStore';
import type { AgentProvider } from '../src/core/provider';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import type { AttentionRecord } from '../src/shared/attention';
import type { AgentSession, SessionStatus } from '../src/shared/model';
import { unreadSinceOf } from '../src/shared/readState';
import { inboxGroupOfSession } from '../src/shared/inbox';
import { attentionParts } from '../src/shared/tabAttention';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ID = 'aaaaaaaa-1111-2222-3333-444444444444';
const KEY = `claude:${ID}`;

class MemStorage {
  doc: Record<string, unknown> = {};
  writes = 0;
  get<T>(key: string, defaultValue: T): T {
    return (key in this.doc ? structuredClone(this.doc[key]) : defaultValue) as T;
  }
  update(key: string, value: unknown): void {
    this.writes++;
    this.doc[key] = structuredClone(value);
  }
}

function session(status: SessionStatus, over: Partial<AgentSession> = {}): AgentSession {
  return { provider: 'claude', sessionId: ID, key: KEY, title: 'proj', status, lastActivityAt: 0, cwd: '/Users/test/proj', projectName: 'proj', ...over };
}

/** A service over `storage` with a hand-turned clock, a captured timer and the real attention recorder. */
function rig(storage = new MemStorage(), opts: { fresh?: boolean; start?: number } = {}) {
  if (opts.fresh === false && !(READ_STATE_STORAGE_KEY in storage.doc)) storage.doc[READ_STATE_STORAGE_KEY] = { v: 1, entries: {} };
  let now = opts.start ?? Date.UTC(2026, 11, 5, 9);
  const records: AttentionRecord[] = [];
  const recorder = new AttentionRecorder({
    log: { isEnabled: true, append: (r) => (records.push(r), true) },
    now: () => now,
    random: () => 0.5,
  });
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const svc = new ReadStateService({
    storage,
    now: () => now,
    record: (key, read, by, extra) => recorder.readChanged(key, read, by, extra),
    setTimer: (run, ms) => {
      const t = { run, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => ((h as { cleared: boolean }).cleared = true),
  });
  const reads = () => records.map((r) => (r.kind === 'session.read' ? `${r.read}:${r.by}` : r.kind));
  return {
    svc,
    storage,
    records,
    reads,
    timers,
    now: () => now,
    advance: (ms: number) => (now += ms),
    /** Past the settle window, so the list is no longer the migration's. */
    settle: () => (now += READ_SETTLE_MS + 1),
  };
}

describe('ReadStateService', () => {
  it('first start migrates: waiting/done unread, long-idle and working ones reviewed, one record each', () => {
    const t = rig();
    const now = t.now();
    t.svc.observe([
      session('done', { key: 'claude:a', sessionId: 'a', lastActivityAt: now - 5 * MIN }),
      session('waiting', { key: 'claude:b', sessionId: 'b', lastActivityAt: now - 3 * HOUR }),
      session('busy', { key: 'claude:c', sessionId: 'c', lastActivityAt: now }),
      session('ended', { key: 'claude:d', sessionId: 'd' }),
    ]);
    expect(['claude:a', 'claude:b', 'claude:c'].map((k) => t.svc.view(k).read)).toEqual(['unread', 'reviewed', 'reviewed']);
    expect(t.reads()).toEqual(['unread:migration', 'reviewed:migration', 'reviewed:migration']);
    expect(t.svc.entry('claude:d')).toBeUndefined();
    // Once settled, a newcomer is not migrated, and a restart is not a first start.
    t.settle();
    t.svc.observe([session('done', { key: 'claude:e', sessionId: 'e', lastActivityAt: t.now() })]);
    expect(t.svc.view('claude:e').read).toBe('reviewed');
    expect(t.reads()).toHaveLength(3);
    const again = rig(t.storage, { start: t.now() });
    again.svc.observe([session('done', { key: 'claude:f', sessionId: 'f', lastActivityAt: again.now() })]);
    expect(again.reads()).toEqual([]);
  });

  it('a turn ending sets unread, including on a reviewed session; a no-op writes nothing', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    expect(t.svc.view(KEY).read).toBe('reviewed');
    expect(t.reads()).toEqual([]);
    t.svc.observe([session('done')]);
    expect(t.svc.view(KEY).read).toBe('unread');
    expect(t.svc.set(KEY, 'reviewed', 'button', { client: 'loopback' })).toBe('applied');
    expect(t.svc.set(KEY, 'reviewed', 'key')).toBe('unchanged');
    // waiting ↔ done is not a new turn.
    t.svc.observe([session('waiting')]);
    expect(t.svc.view(KEY).read).toBe('reviewed');
    t.svc.observe([session('busy')]);
    t.svc.observe([session('waiting')]);
    expect(t.svc.view(KEY).read).toBe('unread');
    expect(t.reads()).toEqual(['unread:auto', 'reviewed:button', 'unread:auto']);
  });

  it('writes session.read records with exactly the plan fields, and no text', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.set(KEY, 'snoozed', 'swipe', { until: t.now() + HOUR, client: 'relay' });
    const [auto, snoozed] = t.records;
    expect(Object.keys(auto!).sort()).toEqual(['at', 'by', 'id', 'kind', 'provider', 'read', 'session', 'v']);
    expect(snoozed).toMatchObject({ kind: 'session.read', read: 'snoozed', by: 'swipe', client: 'relay', snoozeMs: HOUR, session: KEY, v: 1 });
    expect(JSON.stringify(t.records)).not.toContain('/Users/test');
  });

  it('a snooze expires to unread at snoozeUntil, by its timer', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('waiting')]);
    t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR });
    expect(t.svc.view(KEY)).toEqual({ read: 'snoozed', snoozeUntil: t.now() + HOUR });
    const timer = t.timers.at(-1)!;
    expect(timer.ms).toBe(HOUR);
    t.advance(HOUR);
    timer.run();
    expect(t.svc.view(KEY)).toEqual({ read: 'unread' });
    expect(t.reads()).toEqual(['unread:auto', 'snoozed:button', 'unread:snooze-expired']);
  });

  it('survives a restart: state kept, a snooze that passed meanwhile expires, a turn that ended meanwhile is unread', () => {
    const t = rig(undefined, { fresh: false });
    const other = 'claude:bbbbbbbb-1111-2222-3333-444444444444';
    const both = (a: SessionStatus, b: SessionStatus, at = 0) => [
      session(a, { lastActivityAt: at }),
      session(b, { key: other, sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', lastActivityAt: at }),
    ];
    t.svc.observe(both('busy', 'busy'));
    t.svc.observe(both('done', 'done', t.now()));
    t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR });
    t.svc.set(other, 'reviewed', 'button');
    t.svc.dispose();

    // Two hours later, a new daemon. The past snooze arms no timer (it would spin).
    const later = t.now() + 2 * HOUR;
    const r = rig(t.storage, { start: later });
    expect(r.timers).toEqual([]);
    expect(r.svc.view(other).read).toBe('reviewed');
    r.svc.observe(both('done', 'done', later - MIN));
    expect(r.svc.view(KEY).read).toBe('unread');
    expect(r.svc.view(other).read).toBe('unread');
    expect(r.reads()).toEqual(['unread:snooze-expired', 'unread:auto']);
  });

  it('a reviewed session idle across a restart stays reviewed', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done', { lastActivityAt: t.now() })]);
    t.advance(MIN);
    t.svc.set(KEY, 'reviewed', 'button');
    const r = rig(t.storage, { start: t.now() + HOUR });
    r.svc.observe([session('done', { lastActivityAt: t.now() - MIN })]);
    expect(r.svc.view(KEY).read).toBe('reviewed');
    expect(r.reads()).toEqual([]);
  });

  it('prunes ended and vanished sessions once they have been gone a while, not before settling', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy'), session('busy', { key: 'claude:x', sessionId: 'x' })]);
    t.svc.observe([session('ended')]);
    expect(t.svc.entry(KEY)).toBeDefined();
    t.settle();
    t.svc.observe([session('ended')]);
    t.advance(PRUNE_AFTER_MS - 1);
    t.svc.observe([session('ended')]);
    expect(t.svc.entry(KEY)).toBeDefined();
    t.advance(1);
    t.svc.observe([session('ended')]);
    expect(t.svc.entry(KEY)).toBeUndefined();
    expect(t.svc.entry('claude:x')).toBeUndefined();
    expect((t.storage.doc[READ_STATE_STORAGE_KEY] as { entries: object }).entries).toEqual({});
  });

  it('a session resumed before it is pruned keeps its state', () => {
    const t = rig(undefined, { fresh: false });
    t.settle();
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.observe([session('ended')]);
    t.advance(PRUNE_AFTER_MS / 2);
    t.svc.observe([session('ended')]);
    t.svc.observe([session('waiting')]);
    expect(t.svc.view(KEY).read).toBe('unread');
  });

  it('a prompt typed in a terminal marks it reviewed by outside (W5); one from Agent Wrangler is a reply', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.promptSubmitted('claude', ID.toUpperCase());
    expect(t.svc.view(KEY).read).toBe('reviewed');
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    // Sent from a browser: reviewed by reply, and its own UserPromptSubmit is not outside work.
    t.svc.noteSent(KEY, 'lan');
    t.svc.promptSubmitted('claude', ID);
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.advance(OWN_SEND_WINDOW_MS);
    t.svc.promptSubmitted('codex', ID); // another provider's id: not this session
    expect(t.svc.view(KEY).read).toBe('unread');
    expect(t.reads()).toEqual(['unread:auto', 'reviewed:outside', 'unread:auto', 'reviewed:reply', 'unread:auto']);
    expect(t.records[3]).toMatchObject({ client: 'lan' });
  });

  it('a prompt to a session Agent Wrangler runs is never outside work', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy', { runnerOwned: true })]);
    t.svc.observe([session('done', { runnerOwned: true })]);
    t.svc.promptSubmitted('claude', ID);
    expect(t.svc.view(KEY).read).toBe('unread');
  });

  it('closing (through set) marks it reviewed; an ended session is gone', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    expect(t.svc.set(KEY, 'reviewed', 'close', { client: 'loopback' })).toBe('applied');
    t.svc.observe([session('ended')]);
    expect(t.svc.set(KEY, 'unread', 'button')).toBe('gone');
    expect(t.reads()).toEqual(['unread:auto', 'reviewed:close']);
  });

  it('parkArchived (Archive removal, #222): reviewed and parked, never unread, and no records', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    expect(t.svc.view(KEY).read).toBe('unread');
    expect(t.svc.parkArchived([KEY, 'claude:never-seen'])).toBe(2);
    expect(t.svc.view(KEY).read).toBe('reviewed');
    expect(t.svc.view(KEY).parked).toBe(true);
    expect(t.reads()).toEqual(['unread:auto']);
    expect(t.svc.parkArchived([])).toBe(0);
  });

  it('asks change nothing', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.observe([session('blocked', { permissionRequestId: 'r1' })]);
    expect(t.svc.view(KEY).read).toBe('unread');
    expect(t.reads()).toEqual(['unread:auto']);
  });

  it('a snooze needs a time to come back', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('done')]);
    expect(t.svc.set(KEY, 'snoozed', 'button')).toBe('unchanged');
    expect(t.svc.set(KEY, 'snoozed', 'button', { until: t.now() })).toBe('unchanged');
  });
});

describe('a snooze ends with the work it was for (triage review #1)', () => {
  const question = { requestId: 'q1', questions: [] };
  const plan = { requestId: 'p1', plan: '## Plan' };

  it('snoozed on a question, answered, busy, then a new plan: the snooze is over and the plan shows', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('blocked', { pendingQuestion: question })]);
    expect(t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR })).toBe('applied');
    // The ask it was snoozed on is stored with it.
    expect(t.svc.entry(KEY)).toMatchObject({ read: 'snoozed', snoozedAsk: 'q1' });
    expect(t.svc.view(KEY)).toEqual({ read: 'snoozed', snoozeUntil: t.now() + HOUR, snoozedAsk: 'q1' });
    // Answered in the conversation: the session works again.
    t.advance(MIN);
    t.svc.observe([session('busy')]);
    expect(t.svc.view(KEY)).toEqual({ read: 'reviewed' });
    expect(t.reads()).toEqual(['snoozed:button', 'reviewed:auto']);
    // A new plan: nothing hides it.
    t.svc.observe([session('blocked', { pendingPlan: plan })]);
    const s = { ...session('blocked', { pendingPlan: plan }), ...t.svc.view(KEY) };
    expect(inboxGroupOfSession(s, t.now(), { parkAfterMinutes: 120 })).toBe('decision');
    expect(attentionParts([s], 0, t.now()).asks).toBe(1);
    // And the next turn end makes it unread as usual.
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    expect(t.svc.view(KEY).read).toBe('unread');
  });

  it('a snooze on a finished turn ends when it starts working; stuck counts as working too', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.observe([session('done')]);
    t.svc.set(KEY, 'snoozed', 'key', { until: t.now() + HOUR });
    expect(t.svc.entry(KEY)?.snoozedAsk).toBeUndefined();
    t.svc.observe([session('stuck')]);
    expect(t.svc.view(KEY).read).toBe('reviewed');
    expect(t.reads()).toEqual(['unread:auto', 'snoozed:key', 'reviewed:auto']);
  });

  it('a snooze set while it is already working is not ended by that work', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR });
    t.svc.observe([session('busy')]);
    expect(t.svc.view(KEY).read).toBe('snoozed');
  });
});

describe('unread since: the digest clock (triage review #2)', () => {
  it('a second turn on an unread session restarts unreadSince, writes no record and keeps at', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    const first = t.now();
    t.svc.observe([session('done')]);
    expect(unreadSinceOf(t.svc.entry(KEY))).toBe(first);
    t.advance(40 * MIN);
    t.svc.observe([session('busy')]);
    t.advance(2 * MIN);
    const second = t.now();
    t.svc.observe([session('done')]);
    expect(unreadSinceOf(t.svc.entry(KEY))).toBe(second);
    expect(t.svc.entry(KEY)?.at).toBe(first);
    expect(t.reads()).toEqual(['unread:auto']);
    // It survives a restart.
    const again = rig(t.storage, { start: t.now() });
    expect(unreadSinceOf(again.svc.entry(KEY))).toBe(second);
    // Reviewed: no unread-since at all; unread again starts from that change.
    t.svc.set(KEY, 'reviewed', 'button');
    expect(unreadSinceOf(t.svc.entry(KEY))).toBeUndefined();
  });

  it('a snooze that expires while it works is not backdated: the turn end is the unread time', () => {
    const t = rig(undefined, { fresh: false });
    t.svc.observe([session('busy')]);
    t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR });
    t.advance(HOUR);
    t.timers.at(-1)!.run();
    expect(t.svc.view(KEY).read).toBe('unread');
    t.advance(45 * MIN);
    const ended = t.now();
    t.svc.observe([session('done')]);
    expect(unreadSinceOf(t.svc.entry(KEY))).toBe(ended);
  });
});

describe('read state on the store (every client sees one value)', () => {
  it('a mark reviewed reaches every subscriber in the next store update, and ended rows carry none', async () => {
    let rows: AgentSession[] = [session('busy'), session('ended', { key: 'claude:gone', sessionId: 'gone' })];
    const provider = {
      id: 'claude',
      displayName: 'Claude Code',
      onDidChange: () => ({ dispose() {} }),
      scan: async () => rows,
      start: async () => undefined,
      refresh: async () => undefined,
      dispose() {},
    } as unknown as AgentProvider;
    const t = rig(undefined, { fresh: false });
    const store = new SessionStore();
    store.useReadState((key) => t.svc.view(key));
    t.svc.onDidChange(() => store.readStateApplied());
    store.onDidUpdate(() => t.svc.observe(store.sessions));
    const updates: StoreUpdate[] = [];
    store.onDidUpdate((u) => updates.push(u));
    await store.register(provider);
    expect(store.get(KEY)?.read).toBe('reviewed');
    expect(store.get('claude:gone')?.read).toBeUndefined();

    rows = [session('done', { lastActivityAt: 5 })];
    await store.refresh();
    expect(store.get(KEY)?.read).toBe('unread');

    const before = updates.length;
    expect(t.svc.set(KEY, 'snoozed', 'button', { until: t.now() + HOUR })).toBe('applied');
    expect(updates.length).toBe(before + 1);
    expect(updates.at(-1)!.upserted.map((s) => [s.read, s.snoozeUntil])).toEqual([['snoozed', t.now() + HOUR]]);
    t.svc.set(KEY, 'reviewed', 'button');
    expect(store.get(KEY)).toMatchObject({ read: 'reviewed' });
    expect(store.get(KEY)?.snoozeUntil).toBeUndefined();
    store.dispose();
  });
});
