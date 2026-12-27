/** Work cards (#253): the feed, the consolidated outcome, where a card goes and how it reaches the pane. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkCardsSource } from '../src/app/workCards';
import { createAccessGate, ownerContext } from '../src/core/access';
import {
  anchorIndex,
  batchFeed,
  buildFeed,
  CARD_CLOSED_LIMIT,
  headline,
  isSettled,
  phaseOf,
  reportOf,
  TRAILING_SLACK_MS,
  type FeedJournalEntry,
  type WorkCardsData,
} from '../src/shared/workCards';
import type { AgentSession } from '../src/shared/model';
import type { ConversationToHost, HostToConversation } from '../src/shared/messages';
import { createWorkItem, type Worker, type WorkItem } from '../src/shared/workItems';
import type { AgentConversations } from '../src/ui/agentDirectory';
import { ConversationHost, WORK_CARDS_BATCH_MS } from '../src/ui/conversation/conversationHost';

const NOW = 1_800_000_000_000;

function worker(id: string, over: Partial<Worker> = {}): Worker {
  return {
    workerId: id,
    spawnKey: id,
    childId: id,
    attempt: 1,
    provider: 'claude',
    sessionId: `s-${id}`,
    execution: 'running',
    certainty: 'exact',
    integration: 'pending',
    branch: `child/${id}`,
    executionAt: NOW,
    certaintyAt: NOW,
    integrationAt: NOW,
    sessionAt: NOW,
    ...over,
  };
}

function item(id: string, over: Partial<WorkItem> = {}): WorkItem {
  const made = createWorkItem({ id, ownerAgentId: 'a1', project: { kind: 'global' }, objective: `Objective ${id}` }, NOW);
  if ('error' in made) throw new Error(made.error);
  return { ...made.value, state: 'active', ...over };
}

const entry = (id: string, workerId: string, kind: FeedJournalEntry['kind'], over: Partial<FeedJournalEntry> = {}): FeedJournalEntry & { ownerAgentId: string } => ({
  id,
  workId: 'w1',
  workerId,
  kind,
  seq: 1,
  at: NOW,
  certainty: 'exact',
  ownerAgentId: 'a1',
  ...over,
});

const cardsOf = (work: WorkItem[], journal: ReturnType<typeof entry>[] = []) =>
  createWorkCardsSource({ store: { list: work }, journal: { list: () => journal as never } })('a1', 'Lead');

describe('the activity feed', () => {
  const work = item('w1', {
    workers: [worker('one', { execution: 'reported', integration: 'merged', integrationAt: NOW + 5 })],
    verification: { state: 'verified', at: NOW + 4 },
    evidence: [
      { id: 'r', source: 'worker-report', kind: 'report', result: 'none', summary: 'mine', workerId: 'one', at: NOW },
      { id: 'c', source: 'daemon-observed', kind: 'check', result: 'passed', summary: 'tests', workerId: 'one', at: NOW + 1 },
    ],
  });

  it('says each occurrence once: duplicates, overtaken entries and the report evidence are left out', () => {
    const feed = buildFeed(
      [work],
      [entry('e1', 'one', 'report', { summary: 'mine' }), entry('e1', 'one', 'report', { summary: 'mine' }), entry('e0', 'one', 'ask', { superseded: true }), entry('e2', 'gone', 'failed')],
    );
    expect(feed.map((f) => f.id)).toEqual([`integration:one:merged:${NOW + 5}`, `verify:w1:${NOW + 4}`, 'c', 'e1']);
    expect(feed.find((f) => f.id === 'e1')!.text).toMatch(/own claim/);
  });

  it('batches runs of routine updates and keeps a question on its own', () => {
    const feed = buildFeed(
      [item('w1', { workers: [worker('one')] })],
      [entry('a', 'one', 'ask', { at: NOW + 3, ask: 'question' }), entry('b', 'one', 'turn-ended', { at: NOW + 2 }), entry('c', 'one', 'stopped', { at: NOW + 1 })],
    );
    expect(batchFeed(feed).map((r) => ('entry' in r ? r.entry.id : r.batch.map((b) => b.id)))).toEqual(['a', ['b', 'c']]);
  });
});

describe('one outcome for several assignments', () => {
  const data = cardsOf([
    item('ok', { workers: [worker('a', { execution: 'reported' })], evidence: [{ id: 'c', source: 'agent-review', kind: 'check', result: 'passed', summary: 'read the diff', at: NOW }] }),
    item('bad', { workers: [worker('b', { execution: 'failed' }), worker('b2', { execution: 'idle', retryOf: 'b', attempt: 2 })] }),
    item('lost', { workers: [worker('c', { certainty: 'unknown' })] }),
    item('ask', { workers: [worker('d', { execution: 'blocked' })], decisions: [{ id: 'd1', kind: 'question', state: 'open', requestId: 'r', workerId: 'd', at: NOW }] }),
  ]);
  const retried = new Set(data.retried);
  const by = (id: string) => data.items.find((i) => i.id === id)!;

  it('keeps each result, and never reads unknown as done or failed', () => {
    expect(['ok', 'bad', 'lost', 'ask'].map((id) => phaseOf(by(id), retried))).toEqual(['reported', 'no-report', 'unknown', 'needs-you']);
    expect(headline(data.items, retried)).toBe('4 assignments: 1 needs you · 1 unknown · 1 ended without a report · 1 says finished');
    expect(isSettled(by('lost'), retried)).toBe(true);
    expect(isSettled(by('ask'), retried)).toBe(false);
  });

  it('lists evidence, failures, unknowns and what is still open, each naming its assignment', () => {
    const r = reportOf([by('ok'), by('bad'), by('lost')], retried);
    expect(r.verified).toBe('0 of 3 verified');
    expect(r.evidence).toEqual(['Objective ok: passed (agent review): read the diff']);
    expect(r.failures).toEqual(['Objective bad: b failed (retried)']);
    expect(r.unknowns).toContain('Objective bad: b2 ended its turn without a report');
    expect(r.unknowns).toContain('Objective lost: c cannot be seen, so how it ended is unknown');
    expect(r.unknowns).toContain('Objective bad: nothing has checked this; only the worker says what was done');
    expect(r.remaining).toContain('Objective ok: a is not merged');
  });
});

describe('where a card goes', () => {
  const blocks = [
    { at: 100, user: true },
    { at: 110, user: false },
    { at: 200, user: true },
    { at: 210, user: false },
  ];

  it('is the end of the turn it was filed in, and stays there as later turns arrive', () => {
    expect(anchorIndex(blocks, 105, true)).toBe(2);
    expect(anchorIndex([...blocks, { at: 300, user: true }], 105, true)).toBe(2);
    expect(anchorIndex(blocks, 250, true)).toBe(4);
  });

  it('has no place for work from before what is shown, or after an earlier conversation ended', () => {
    expect(anchorIndex(blocks, 50, true)).toBeUndefined();
    expect(anchorIndex([], 105, true)).toBeUndefined();
    expect(anchorIndex(blocks, 210 + TRAILING_SLACK_MS + 1, false)).toBeUndefined();
    expect(anchorIndex(blocks, 215, false)).toBe(4);
  });

  it('goes at the end of the current conversation when no block says when', () => {
    expect(anchorIndex([{ user: true }], 105, true)).toBe(1);
    expect(anchorIndex([{ user: true }], 105, false)).toBeUndefined();
  });
});

describe('the daemon’s projection', () => {
  it('is one agent’s, keeps closed work beyond the panel’s cap and says what it left out', () => {
    const closed = Array.from({ length: CARD_CLOSED_LIMIT + 2 }, (_, i) => item(`c${i}`, { closeout: { status: 'closed', disposition: 'accepted', at: NOW }, updatedAt: NOW - i }));
    const data = cardsOf([...closed, item('open'), item('other', { ownerAgentId: 'a2' })]);
    expect(data.items).toHaveLength(CARD_CLOSED_LIMIT + 1);
    expect(data.older).toBe(2);
    expect(data.items.some((i) => i.id === 'other')).toBe(false);
  });
});

describe('the overlay sends nothing', () => {
  it('has no way to post a message, so it cannot start a turn or answer a prompt', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/webview/conversation/workCards.ts'), 'utf8');
    expect(source).not.toMatch(/paneApi|\.post\(|postMessage|innerHTML/);
  });
});

const hosts: ConversationHost[] = [];
afterEach(() => {
  hosts.splice(0).forEach((h) => h.dispose());
  vi.useRealTimers();
});

describe('work cards over the wire', () => {
  function rig() {
    const disposable = () => ({ dispose() {} });
    let receive!: (m: ConversationToHost) => void;
    let changed = () => {};
    const messages: HostToConversation[] = [];
    const draft: AgentSession = { provider: 'claude', sessionId: 'agent:a1', key: 'agent:a1', title: 'PO', status: 'done', lastActivityAt: 1 };
    let data: WorkCardsData = cardsOf([]);
    const agents: AgentConversations = {
      draft: () => ({ session: draft }),
      start: async () => {},
      memoryFor: () => undefined,
      memory: () => ({}),
      resumesOnType: () => false,
      workCardsFor: () => data,
      onDidChangeWork: (l) => ((changed = l), disposable()),
      onDidChange: disposable,
    };
    type Args = ConstructorParameters<typeof ConversationHost>;
    const host = new ConversationHost(
      { postMessage: async (m) => (messages.push(m as HostToConversation), true), onDidReceiveMessage: (l) => ((receive = l), disposable()) },
      { onDidUpdate: disposable, get: () => undefined } as unknown as Args[1],
      {} as Args[2], {} as Args[3],
      { onDidChange: disposable, get: () => undefined } as unknown as Args[4],
      { touch() {} }, {} as Args[6], {} as Args[7], {} as Args[8], () => {}, {} as Args[10],
      { context: ownerContext('browser'), gate: createAccessGate() },
      undefined,
      agents,
    );
    hosts.push(host);
    const sent = () => messages.filter((m) => m.type === 'workCards');
    return { host, messages, sent, receive: (m: ConversationToHost) => receive(m), change: (next: WorkCardsData) => ((data = next), changed()) };
  }

  it('follows the conversation, then sends a burst of changes once and an unchanged state not at all', async () => {
    const r = rig();
    r.receive({ type: 'ready' });
    r.host.show('agent:a1');
    await vi.waitFor(() => expect(r.sent()).toHaveLength(1));
    expect(r.messages.findIndex((m) => m.type === 'init')).toBeLessThan(r.messages.findIndex((m) => m.type === 'workCards'));
    vi.useFakeTimers();
    r.change(cardsOf([item('w1')]));
    r.change(cardsOf([item('w1'), item('w2')]));
    vi.advanceTimersByTime(WORK_CARDS_BATCH_MS);
    expect(r.sent()).toHaveLength(2);
    r.change(cardsOf([item('w1'), item('w2')]));
    vi.advanceTimersByTime(WORK_CARDS_BATCH_MS);
    expect(r.sent()).toHaveLength(2);
  });
});
