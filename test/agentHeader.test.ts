import { afterEach, describe, expect, it, vi } from 'vitest';
import { availabilityText, workSummary, type AgentHeaderView } from '../src/shared/agentHeader';
import { distinctLabels, projectId, type ProjectRef } from '../src/shared/projects';
import { ConversationHost } from '../src/ui/conversation/conversationHost';
import { createAccessGate, ownerContext } from '../src/core/access';
import type { ConversationToHost, HostToConversation } from '../src/shared/messages';
import type { AgentSession } from '../src/shared/model';
import type { AgentConversations } from '../src/ui/agentDirectory';

const project = (over: Partial<NonNullable<AgentHeaderView['project']>['counts']> = {}, agents = 1): AgentHeaderView['project'] => ({
  label: 'proj',
  agents,
  counts: { activeWork: 0, runningWorkers: 0, unknownWorkers: 0, needsYou: 0, ...over },
});

describe('availability is separate from background work', () => {
  it('a running worker does not make the agent busy', () => {
    expect(availabilityText({ availability: 'ready', shown: 'current' }, undefined, 0)).toEqual({ tone: 'ready', label: 'Ready' });
    expect(workSummary(project({ runningWorkers: 2 }))).toEqual({ text: '2 workers running', needsYou: false });
  });

  it('the driven turn is newer than the snapshot, either way', () => {
    expect(availabilityText({ availability: 'busy', shown: 'current' }, { busy: false }, 0).tone).toBe('ready');
    expect(availabilityText({ availability: 'ready', shown: 'current' }, { busy: true }, 2).label).toBe('Replying · 2 queued');
    expect(availabilityText({ availability: 'needs-you', shown: 'current' }, { busy: true }, 0).tone).toBe('needs-you');
  });

  it('says an earlier conversation is one', () => {
    expect(availabilityText({ availability: 'busy', shown: 'earlier' }, { busy: false }, 0).tone).toBe('earlier');
  });

  it('words the counts, and what Stop leaves running', () => {
    expect(workSummary(project())?.text).toBe('No workers running');
    expect(workSummary(project({ runningWorkers: 1, needsYou: 1 }, 2), true)).toEqual({
      text: '1 to decide · 1 worker running · across this project · Stop ends only this reply',
      needsYou: true,
    });
    expect(workSummary(undefined)).toBeUndefined();
  });
});

describe('two projects with one folder name', () => {
  const repo = (root: string): ProjectRef => ({ kind: 'repo', root });

  it('are told apart by the folders above them', () => {
    const refs = [repo('/Users/test/work/proj'), repo('/Users/test/play/proj'), repo('/Users/test/other')];
    const labels = distinctLabels(refs);
    expect(refs.map((r) => labels.get(projectId(r)))).toEqual(['proj (work)', 'proj (play)', 'other']);
  });

  it('take more folders when the parent is the same name too', () => {
    const refs = [repo('/Users/a/code/proj'), repo('/Users/b/code/proj')];
    const labels = distinctLabels(refs);
    expect(refs.map((r) => labels.get(projectId(r)))).toEqual(['proj (a/code)', 'proj (b/code)']);
  });
});

const hosts: ConversationHost[] = [];
afterEach(() => hosts.splice(0).forEach((host) => host.dispose()));

function rig() {
  const disposable = () => ({ dispose() {} });
  let receive!: (m: ConversationToHost) => void;
  let changed: () => void = () => {};
  const messages: HostToConversation[] = [];
  const draft: AgentSession = { provider: 'claude', sessionId: 'agent:a1', key: 'agent:a1', title: 'PO', status: 'done', lastActivityAt: 1 };
  let header: AgentHeaderView = { agentId: 'a1', agentName: 'PO', role: 'Backlog', provider: 'claude', availability: 'empty', shown: 'current', project: project(), history: [] };
  const agents: AgentConversations = {
    draft: () => ({ session: draft }),
    start: async () => {},
    memoryFor: () => undefined,
    memory: () => ({}),
    resumesOnType: () => false,
    headerFor: () => header,
    onDidChange: (l) => ((changed = l), disposable()),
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
  return {
    host,
    messages,
    receive: (m: ConversationToHost) => receive(m),
    setHeader: (next: Partial<AgentHeaderView>) => {
      header = { ...header, ...next };
      changed();
    },
  };
}

describe('the agent header over the wire', () => {
  it('comes with the conversation and is sent again only when it changes', async () => {
    const r = rig();
    r.receive({ type: 'ready' });
    r.host.show('agent:a1');
    await vi.waitFor(() => expect(r.messages.find((m) => m.type === 'init')).toMatchObject({ agentHeader: { agentName: 'PO' } }));
    r.setHeader({});
    expect(r.messages.filter((m) => m.type === 'agentHeader')).toHaveLength(0);
    r.setHeader({ project: project({ runningWorkers: 1 }) });
    expect(r.messages.filter((m) => m.type === 'agentHeader')).toHaveLength(1);
  });
});
