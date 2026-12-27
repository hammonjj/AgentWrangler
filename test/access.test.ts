/**
 * The access boundary (#123): every way in authorises before it acts.
 *
 * The structural half enumerates each dispatcher's entry points with mapped
 * types — every pane message type, every row action, every `SessionActions`
 * method, every control-backend method — so adding one without a sample here
 * is a type error. Each is then driven with an `authorize` that records and
 * refuses, and the test asserts that authorise ran exactly once, in a context
 * with a principal and a `via`, and that nothing behind the dispatcher ran.
 * The remote service's half lives in `remoteService.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ACTIONS,
  LOCAL_OWNER,
  authorize,
  createAccessGate,
  ownerContext,
  type AccessAuditRecord,
  type ActionName,
  type Authorizer,
  type BoundAccess,
  type PrincipalId,
  type RequestContext,
  type Via,
} from '../src/core/access';
import { DashboardHost } from '../src/ui/dashboardHost';
import { ConversationHost } from '../src/ui/conversation/conversationHost';
import { guardSessionActions, AccessDeniedError } from '../src/ui/guardedActions';
import type { SessionActions } from '../src/ui/actions';
import type { PaneChannel } from '../src/ui/paneChannel';
import { createControlBackend } from '../src/app/controlBackend';
import type { AgentWranglerApp } from '../src/app/createApp';
import type { ControlBackend } from '../src/core/control/server';
import { ControlError } from '../src/core/control/server';
import { RPC_UNAUTHORIZED } from '../src/core/control/protocol';
import type { SessionHandle } from '../src/core/session/sessionHandle';
import type { ConversationToHost, DashboardAction, DashboardToHost, HostToConversation } from '../src/shared/messages';
import type { AgentSession } from '../src/shared/model';

// ---- fakes ----

/** Every call on any dependency, by name. A refused request must leave this empty. */
type Calls = string[];

/**
 * A dependency that records any method called on it and returns a disposable,
 * so constructors can subscribe. Reading anything but a method is not
 * expected on a refused path, and would show up as a recorded call if it were.
 */
function recorder(calls: Calls, name: string): never {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        return (..._args: unknown[]) => {
          calls.push(`${name}.${prop}`);
          return { dispose() {} };
        };
      },
    },
  ) as never;
}

/** An `authorize` that writes down what it was asked and refuses (or allows) it. */
function recordingAuthorizer(decision: 'allow' | 'deny' = 'deny') {
  const asked: { ctx: RequestContext; action: ActionName; resource?: string }[] = [];
  const fn: Authorizer = (ctx, action, resource) => {
    asked.push({ ctx, action, resource: resource?.id });
    return decision;
  };
  return { fn, asked };
}

function access(authorizeFn: Authorizer, via: Via = 'browser'): BoundAccess & { audit: AccessAuditRecord[] } {
  const audit: AccessAuditRecord[] = [];
  return {
    context: ownerContext(via, { connectionId: 'conn-1', deviceId: 'dev-1' }),
    gate: createAccessGate({ authorize: authorizeFn, audit: { write: (r) => audit.push(r) } }),
    audit,
  };
}

function channel<T>(): PaneChannel & { receive(m: T): void; posted: unknown[] } {
  let listener: (m: T) => void = () => undefined;
  const posted: unknown[] = [];
  return {
    postMessage: async (m) => {
      posted.push(m);
      return true;
    },
    onDidReceiveMessage: (l) => {
      listener = l as (m: T) => void;
      return { dispose() {} };
    },
    receive: (m: T) => listener(m),
    posted,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const KEY = 'claude:synthetic-1';

// ---- samples: one or more of every entry point, enforced by the types ----

type Samples<U extends { type: string }> = { [T in U['type']]: Extract<U, { type: T }>[] };

/** Every row action. A `Record`, so a new `DashboardAction` fails to compile here. */
const ROW_ACTIONS: Record<DashboardAction, true> = {
  openInTab: true, rename: true, resume: true, resumeHere: true, copyId: true, close: true,
  dismiss: true, pause: true, unpause: true, allow: true, deny: true, always: true,
  markReviewed: true, markUnread: true, snooze: true, park: true, unpark: true,
};

const DASHBOARD: Samples<DashboardToHost> = {
  ready: [{ type: 'ready' }],
  rowClick: [{ type: 'rowClick', key: KEY }],
  subagentProgress: [{ type: 'subagentProgress', key: KEY, agentId: 'a1' }],
  workerDetail: [{ type: 'workerDetail', requestId: 'r1', workId: 'w-0000000000000000', workerId: 'wk-0000000000000000', part: 'transcript' }],
  action: (Object.keys(ROW_ACTIONS) as DashboardAction[]).map((action) => ({ type: 'action', key: KEY, action, requestId: 'r1' })),
  answerQuestion: [{ type: 'answerQuestion', key: KEY, requestId: 'r1', answers: { q: 'a' } }],
  openExternal: [{ type: 'openExternal', url: 'https://example.com' }],
  refresh: [{ type: 'refresh' }],
  installHooks: [{ type: 'installHooks' }],
  setColumns: [{ type: 'setColumns', prefs: {} as never }],
  newConversation: [{ type: 'newConversation', cwd: '/Users/test/proj', provider: 'claude' }],
  taskMenu: [{ type: 'taskMenu', cwd: '/Users/test/proj' }],
  newMission: [{ type: 'newMission', cwd: '/Users/test/proj' }],
  mission: [{ type: 'mission', missionId: 'm1', op: { kind: 'approve' } as never, requestId: 'r1' }],
  setRunnerModel: [{ type: 'setRunnerModel', provider: 'anthropic', model: 'synthetic' }],
  setRunnerEffort: [{ type: 'setRunnerEffort', provider: 'openai', effort: 'high' }],
  browseProject: [{ type: 'browseProject' }],
  removeProject: [{ type: 'removeProject', dir: '/Users/test/proj' }],
  setProjectFavourite: [{ type: 'setProjectFavourite', dir: '/Users/test/proj', favourite: true }],
  refreshProjects: [{ type: 'refreshProjects' }],
  listSkills: [{ type: 'listSkills' }],
  readSkill: [{ type: 'readSkill', id: 'user:pr', requestId: 'r1' }],
  saveSkill: [{ type: 'saveSkill', id: 'user:pr', text: '---\nname: pr\n---', requestId: 'r2' }],
  pauseAll: [{ type: 'pauseAll', pause: true }],
  workAction: [
    { type: 'workAction', requestId: 'r1', workId: 'w-synthetic', spec: { action: 'cancel' } },
    { type: 'workAction', requestId: 'r1', workId: 'w-synthetic', spec: { action: 'stop', workerId: 'wk-synthetic' } },
  ],
  workReview: [{ type: 'workReview', requestId: 'r1', workId: 'w-synthetic' }],
  openAgent: [{ type: 'openAgent', id: 'a1' }],
  projectDefaultAgent: [{ type: 'projectDefaultAgent', projectId: 'p-0000000000000000', id: 'a1' }],
  saveAgent: [{ type: 'saveAgent', agent: { name: 'PO', role: 'Owns the backlog', scope: { kind: 'global' }, provider: 'claude' }, requestId: 'r1' }],
  deleteAgent: [{ type: 'deleteAgent', id: 'a1' }],
  agentNewConversation: [{ type: 'agentNewConversation', id: 'a1' }],
  agentFlag: [{ type: 'agentFlag', id: 'a1', flag: 'pinned', on: true }],
  agentMemory: [{ type: 'agentMemory', id: 'a1', op: { op: 'forget', itemId: 'm-00000000' }, requestId: 'r1' }],
  agentMakeCurrent: [{ type: 'agentMakeCurrent', id: 'a1', key: KEY, requestId: 'r1' }],
  assignSession: [
    { type: 'assignSession', key: KEY, agentId: 'a1', requestId: 'r1' },
    { type: 'assignSession', key: KEY, requestId: 'r2' },
  ],
  saveJob: [{ type: 'saveJob', job: { name: 'J', schedule: { weekdays: [1], time: '07:30' }, provider: 'claude', folder: '/Users/test/proj', prompt: 'p' }, requestId: 'r1' }],
  jobEnable: [{ type: 'jobEnable', id: 'j1', on: true, requestId: 'r1' }],
  deleteJob: [{ type: 'deleteJob', id: 'j1' }],
  runJob: [{ type: 'runJob', id: 'j1', requestId: 'r1' }],
  previewJob: [{ type: 'previewJob', id: 'j1', requestId: 'r1' }],
};

const CONVERSATION: Samples<ConversationToHost> = {
  ready: [{ type: 'ready' }],
  delegationOfferDecision: [{ type: 'delegationOfferDecision', offerId: 'o1', outcome: 'accepted' }],
  send: [{ type: 'send', text: 'synthetic', requestId: 's1', sessionKey: KEY }],
  cancelSend: [{ type: 'cancelSend' }],
  interrupt: [{ type: 'interrupt' }],
  decide: [{ type: 'decide', requestId: 'r1', decision: 'allow' }],
  answer: [{ type: 'answer', requestId: 'r1', answers: { q: 'a' } }],
  plan: [{ type: 'plan', requestId: 'r1', decision: 'approve' }],
  setPermissionMode: [{ type: 'setPermissionMode', mode: 'default' }],
  setModel: [{ type: 'setModel', model: 'synthetic' }],
  setEffort: [{ type: 'setEffort', effort: 'high' }],
  adopt: [{ type: 'adopt' }],
  release: [{ type: 'release' }],
  openInTab: [{ type: 'openInTab' }],
  resumeHere: [{ type: 'resumeHere' }],
  installHooks: [{ type: 'installHooks' }],
  requestBlockText: [{ type: 'requestBlockText', id: 'b1' }],
  archive: [{ type: 'archive', requestId: 'r1' }],
  subagent: [{ type: 'subagent', id: 'b1', toolUseId: 't1' }],
  openDiff: [{ type: 'openDiff', file: '/Users/test/proj/a.ts', patch: '' }],
  openExternal: [{ type: 'openExternal', url: 'https://example.com' }],
  openFile: [{ type: 'openFile', path: '/Users/test/proj/a.ts' }],
  runOffer: [{ type: 'runOffer', offerId: 'o1' }],
  taskAction: [{ type: 'taskAction', missionId: 'm1', action: 'retry' as never }],
  proposalDecision: [{ type: 'proposalDecision', missionId: 'm1', decision: 'cancel' as never }],
  delegationAction: [{ type: 'delegationAction', missionId: 'm1', action: 'cancel' as never }],
  agentMemory: [{ type: 'agentMemory', agentId: 'a1', op: { op: 'approve', proposalId: 'p-00000000' }, requestId: 'r1' }],
  agentWake: [{ type: 'agentWake', agentId: 'a1', op: 'off' }],
  openAttempt: [{ type: 'openAttempt', sessionKey: KEY }],
  dictate: [{ type: 'dictate', action: 'start' }],
  dictateAudio: [{ type: 'dictateAudio', mime: 'audio/webm', durationMs: 1000, data: 'AAAA' }],
  uploadChunk: [{ type: 'uploadChunk', id: 'u1', name: 'a.txt', index: 0, count: 1, size: 3, data: 'AAAA' }],
  fileSuggest: [{ type: 'fileSuggest', query: 'a' }],
  dropPaths: [{ type: 'dropPaths', paths: ['/Users/test/proj/a.ts'] }],
};

const all = <U extends { type: string }>(s: Samples<U>): U[] => Object.values(s).flat() as U[];

// ---- rigs ----

function dashboardRig(authorizeFn: Authorizer) {
  const calls: Calls = [];
  const webview = channel<DashboardToHost>();
  const acc = access(authorizeFn);
  const r = (n: string) => recorder(calls, n);
  const host = new DashboardHost(
    webview, r('store'), r('actions'), r('health'), r('usage'), r('codexUsage'), r('columns'),
    r('runners'), r('projects'), r('launcher'), r('pause'), r('settings'), r('dialogs'), r('models'),
    acc, r('tasks'), r('missions'),
  );
  calls.length = 0; // the constructor's subscriptions
  return { host, calls, webview, acc };
}

function conversationRig(authorizeFn: Authorizer) {
  const calls: Calls = [];
  const webview = channel<ConversationToHost>();
  const acc = access(authorizeFn);
  const r = (n: string) => recorder(calls, n);
  const disposable = () => ({ dispose() {} });
  const session = { key: KEY, sessionId: 'synthetic-1', provider: 'claude', cwd: '/Users/test/proj', status: 'waiting' } as AgentSession;
  const act = (name: string) => async () => {
    calls.push(`handle.${name}`);
    return 'applied';
  };
  // A live session the pane is bound to, so every message has something it could act on.
  const handle = {
    provider: 'claude', sessionId: session.sessionId, liveSession: session, canSend: true, lifecycle: 'running',
    composer: { busy: true },
    onReset: disposable, onAppend: disposable, onPatch: disposable, onComposer: disposable,
    history: async () => ({ blocks: [], truncated: false }), snapshot: () => ({ blocks: [], truncated: false }),
    send: act('send'), interrupt: act('interrupt'), decide: act('decide'), answer: act('answer'), decidePlan: act('decidePlan'),
    setPermissionMode: act('setPermissionMode'), setModel: act('setModel'), setEffort: act('setEffort'),
    fullBlockText: () => {
      calls.push('handle.fullBlockText');
      return undefined;
    },
  } as unknown as SessionHandle;
  type Args = ConstructorParameters<typeof ConversationHost>;
  const host = new ConversationHost(
    webview,
    { onDidUpdate: disposable, get: () => session } as unknown as Args[1],
    r('provider'), r('codexProvider'),
    { onDidChange: disposable, get: () => handle } as unknown as Args[4],
    r('runners'), r('actions'), r('dictation'), r('files'), () => undefined, r('ui'),
    acc, r('tasks'),
  );
  host.showSession(handle);
  calls.length = 0; // binding touches the runner; that is not a request
  return { host, calls, webview, acc };
}

// ---- the policy ----

describe('authorize: single-user policy', () => {
  it('allows the owner every action, through every channel', () => {
    for (const via of ['browser', 'cli', 'daemon'] as const) {
      for (const action of Object.keys(ACTIONS) as ActionName[]) {
        expect(authorize(ownerContext(via), action)).toBe('allow');
      }
    }
  });

  it('denies any other principal', () => {
    const stranger = { principal: { id: 'someone-else' as PrincipalId, kind: 'owner' as const }, via: 'browser' as const };
    expect(authorize(stranger, 'view.read')).toBe('deny');
    expect(authorize(stranger, 'session.send')).toBe('deny');
  });

  it('never treats a device or connection id as identity', () => {
    // A device or tab claiming to be the owner is still nobody...
    const forged = {
      principal: { id: 'device-x' as PrincipalId, kind: 'owner' as const },
      via: 'browser' as const,
      deviceId: LOCAL_OWNER.id,
      connectionId: LOCAL_OWNER.id,
    };
    expect(authorize(forged, 'session.send')).toBe('deny');
    // ...and the owner is the owner whatever device or tab it is on.
    expect(authorize(ownerContext('browser', { deviceId: 'anything', connectionId: 'anything' }), 'session.send')).toBe('allow');
  });
});

describe('access gate: audit', () => {
  it('audits a mutating action with principal, via and attribution ids, and not a read', () => {
    const records: AccessAuditRecord[] = [];
    const gate = createAccessGate({ audit: { write: (r) => records.push(r) } });
    const ctx = ownerContext('browser', { deviceId: 'dev-1', connectionId: 'conn-1' });
    expect(gate.admit(ctx, 'view.read')).toBe(true);
    expect(gate.admit(ctx, 'session.open', { kind: 'session', id: KEY })).toBe(true);
    expect(records).toEqual([]);
    expect(gate.admit(ctx, 'session.close', { kind: 'session', id: KEY })).toBe(true);
    expect(records).toEqual([
      { event: 'authorized', principal: 'local-owner', via: 'browser', action: 'session.close', resource: { kind: 'session', id: KEY }, deviceId: 'dev-1', connectionId: 'conn-1' },
    ]);
  });

  it('audits every refusal, reads included', () => {
    const records: AccessAuditRecord[] = [];
    const gate = createAccessGate({ authorize: () => 'deny', audit: { write: (r) => records.push(r) } });
    expect(gate.admit(ownerContext('cli'), 'view.read')).toBe(false);
    expect(records).toEqual([{ event: 'refused-unauthorised', principal: 'local-owner', via: 'cli', action: 'view.read' }]);
  });
});

// ---- the dispatchers ----

describe('DashboardHost: every message is authorised before it acts', () => {
  it.each(all(DASHBOARD).map((m) => [m.type === 'action' ? `action:${m.action}` : m.type, m] as const))(
    '%s: refused → authorised once, as the owner via browser, and nothing ran',
    async (_name, m) => {
      const auth = recordingAuthorizer('deny');
      const rig = dashboardRig(auth.fn);
      rig.webview.receive(m);
      await flush();
      expect(auth.asked).toHaveLength(1);
      expect(auth.asked[0].ctx.principal).toBe(LOCAL_OWNER);
      expect(auth.asked[0].ctx.via).toBe('browser');
      expect(rig.calls).toEqual([]);
      // The one thing a refusal posts: an agent change is answered, so the Agents view is not left waiting.
      const answers: Record<string, unknown> = {
        saveAgent: { type: 'agentSaved', requestId: 'r1', error: 'Not permitted.' },
        agentMemory: { type: 'agentResult', requestId: 'r1', error: 'Not permitted.' },
        agentMakeCurrent: { type: 'agentResult', requestId: 'r1', error: 'Not permitted.' },
        assignSession: { type: 'agentResult', requestId: (m as { requestId?: string }).requestId, error: 'Not permitted.' },
        saveJob: { type: 'jobResult', requestId: 'r1', error: 'Not permitted.' },
        jobEnable: { type: 'jobResult', requestId: 'r1', error: 'Not permitted.' },
        runJob: { type: 'jobResult', requestId: 'r1', error: 'Not permitted.' },
        previewJob: { type: 'jobPreview', requestId: 'r1', id: 'j1', error: 'Not permitted.' },
        readSkill: { type: 'skillText', requestId: 'r1', id: 'user:pr', error: 'Not permitted.' },
        saveSkill: { type: 'skillSaved', requestId: 'r2', error: 'Not permitted.' },
        workAction: { type: 'workActionResult', requestId: 'r1', outcome: 'refused', message: 'Not permitted.' },
        workReview: { type: 'workReviewResult', requestId: 'r1', error: 'Not permitted.' },
      };
      expect(rig.webview.posted).toEqual(answers[m.type] ? [answers[m.type]] : []);
      expect(rig.acc.audit).toHaveLength(1);
      expect(rig.acc.audit[0]).toMatchObject({ event: 'refused-unauthorised', principal: 'local-owner', via: 'browser' });
      rig.host.dispose();
    },
  );

  it('allowed, a mutating message reaches its action and is audited', async () => {
    const auth = recordingAuthorizer('allow');
    const rig = dashboardRig(auth.fn);
    rig.webview.receive({ type: 'action', key: KEY, action: 'close' });
    rig.webview.receive({ type: 'setColumns', prefs: {} as never });
    await flush();
    expect(rig.calls).toEqual(['actions.closeSession', 'columns.set']);
    expect(rig.acc.audit.map((r) => [r.event, r.action, r.resource?.id])).toEqual([
      ['authorized', 'session.close', KEY],
      ['authorized', 'prefs.write', undefined],
    ]);
    rig.host.dispose();
  });
});

describe('ConversationHost: every message is authorised before it acts', () => {
  it.each(all(CONVERSATION).map((m) => [m.type, m] as const))(
    '%s: refused → authorised once, as the owner via browser, and nothing ran',
    async (_name, m) => {
      const auth = recordingAuthorizer('deny');
      const rig = conversationRig(auth.fn);
      rig.webview.receive(m);
      await flush();
      expect(auth.asked).toHaveLength(1);
      expect(auth.asked[0].ctx.principal).toBe(LOCAL_OWNER);
      expect(auth.asked[0].ctx.via).toBe('browser');
      expect(rig.calls).toEqual([]);
      // The one thing a refusal posts: a send is answered, so the composer is not left waiting.
      const posted = rig.webview.posted as HostToConversation[];
      if (m.type === 'send') expect(posted).toEqual([{ type: 'sendResult', requestId: 's1', error: 'Not permitted.' }]);
      else if (m.type === 'agentMemory') expect(posted).toEqual([{ type: 'agentMemoryResult', requestId: 'r1', error: 'Not permitted.' }]);
      else expect(posted).toEqual([]);
      rig.host.dispose();
    },
  );

  it('allowed, a mutating message reaches the session and is audited against it', async () => {
    const auth = recordingAuthorizer('allow');
    const rig = conversationRig(auth.fn);
    rig.webview.receive({ type: 'interrupt' });
    rig.webview.receive({ type: 'release' });
    await flush();
    expect(rig.calls).toEqual(['handle.interrupt', 'actions.release']);
    expect(rig.acc.audit.map((r) => [r.action, r.resource?.id, r.connectionId])).toEqual([
      ['session.interrupt', KEY, 'conn-1'],
      ['session.release', KEY, 'conn-1'],
    ]);
    rig.host.dispose();
  });
});

describe('guardSessionActions: the menu, the tray and the remote link', () => {
  const SAMPLES: { [K in keyof SessionActions]: (a: SessionActions) => unknown } = {
    smartOpen: (a) => a.smartOpen(KEY),
    openInTab: (a) => a.openInTab(KEY),
    rename: (a) => a.rename(KEY),
    adopt: (a) => a.adopt(KEY),
    adoptAndSend: (a) => a.adoptAndSend(KEY, 'synthetic', undefined, new AbortController().signal),
    release: (a) => a.release(KEY),
    closeSession: (a) => a.closeSession(KEY),
    pauseSession: (a) => a.pauseSession(KEY, true),
    pauseAll: (a) => a.pauseAll(true),
    resume: (a) => a.resume(KEY),
    copyId: (a) => a.copyId(KEY),
    reveal: (a) => a.reveal(KEY),
    refreshAll: (a) => a.refreshAll(),
    openExternal: (a) => a.openExternal('https://example.com'),
    openFile: (a) => a.openFile('/Users/test/proj/a.ts'),
    installHooks: (a) => a.installHooks(),
    decidePermission: (a) => a.decidePermission(KEY, 'allow'),
    answerQuestion: (a) => a.answerQuestion(KEY, 'r1', {}),
    decidePlan: (a) => a.decidePlan(KEY, 'r1', true),
    markReviewed: (a) => a.markReviewed(KEY),
    markUnread: (a) => a.markUnread(KEY),
    snooze: (a) => a.snooze(KEY, Date.now() + 60_000),
    park: (a) => a.park(KEY),
    unpark: (a) => a.unpark(KEY),
  };

  it.each(Object.entries(SAMPLES))('%s: refused → nothing ran', async (_name, call) => {
    const calls: Calls = [];
    const auth = recordingAuthorizer('deny');
    const guarded = guardSessionActions(recorder(calls, 'actions'), access(auth.fn, 'cli'));
    const result = call(guarded);
    if (result instanceof Promise) {
      const settled = await result.then((v) => v, (e: unknown) => e);
      if (settled !== false) expect(settled).toBeInstanceOf(AccessDeniedError);
    }
    expect(auth.asked).toHaveLength(1);
    expect(auth.asked[0].ctx.via).toBe('cli');
    expect(calls).toEqual([]);
  });

  it('allowed, the call goes through', () => {
    const calls: Calls = [];
    const guarded = guardSessionActions(recorder(calls, 'actions'), access(recordingAuthorizer('allow').fn));
    void guarded.decidePermission(KEY, 'deny');
    expect(calls).toEqual(['actions.decidePermission']);
  });
});

describe('control backend (aw): every method is authorised before it acts', () => {
  function rig(decision: 'allow' | 'deny') {
    const calls: Calls = [];
    const session = { key: KEY, sessionId: 'synthetic-1', provider: 'claude', status: 'waiting', lastActivityAt: 1 } as AgentSession;
    const spy = (name: string, value?: unknown) => vi.fn(async () => {
      calls.push(name);
      return value;
    });
    const handle = { canSend: true, send: spy('handle.send', 'applied'), snapshot: () => ({ blocks: [], truncated: false, seq: 0 }) };
    const kid = { key: KEY, provider: 'claude', sessionId: 'synthetic-1', origin: { kind: 'child', agentId: 'agent-a', childId: 'kid' } };
    const app = {
      store: { sessions: [session] },
      archive: { isArchived: () => false },
      readState: {
        set: () => calls.push('readState.set'),
        noteSent: () => calls.push('readState.noteSent'),
        view: () => ({ read: 'reviewed' }),
        isParked: () => false,
        park: () => (calls.push('readState.park'), 'applied'),
        unpark: () => (calls.push('readState.unpark'), 'applied'),
      },
      sessions: { get: () => handle, onDidChange: () => ({ dispose() {} }), list: () => [] },
      sessionRegistry: { get: () => undefined },
      sessionCounts: () => ({ hosted: 0, local: 0 }),
      attentionNow: () => ({ total: 0, asks: 0, turns: 0, missions: 0 }),
      runBy: () => 'app',
      projects: { value: [] },
      stopSession: spy('stopSession', 'stopped'),
      nicknames: {
        set: () => calls.push('nicknames.set'),
        get: () => 'Synthetic name',
      },
      shortcuts: {
        offers: {
          set: (_k: string, o: unknown[]) => {
            calls.push('offers.set');
            return o;
          },
          clear: () => calls.push('offers.clear'),
        },
      },
      proposeTask: spy('proposeTask', {}),
      proposeAgentMemory: spy('proposeAgentMemory', { agentName: 'PO' }),
      delegate: spy('delegate', {}),
      jobs: { save: spy('jobs.save', { id: 'j-1' }), views: () => [] },
      taskList: () => {
        calls.push('taskList');
        return [];
      },
      taskMissions: () => [{ id: '01SYNTHETICMISSION0001', title: 'Synthetic' }],
      taskMission: (id: string) => (id === '01SYNTHETICMISSION0001' ? { id, title: 'Synthetic', state: 'running' } : undefined),
      cancelMission: spy('cancelMission', undefined),
      storedMissions: () => [{ id: '01SYNTHETICMISSION0001', title: 'Synthetic', state: 'running' }],
      children: {
        callerOf: () => ({ agent: { id: 'agent-a', name: 'Synthetic PO' } }),
        workerOf: () => ({ workId: 'w-synthetic', ownerAgentId: 'agent-a', workerId: 'wk-synthetic' }),
        resolve: () => ({ key: KEY, entry: kid }),
        view: () => ({ childId: 'kid', key: KEY }),
        list: () => {
          calls.push('children.list');
          return [];
        },
        spawn: spy('children.spawn', { child: {}, repo: '/Users/test/proj' }),
        send: spy('children.send', { outcome: 'applied' }),
        stop: spy('children.stop', 'stopped'),
        done: spy('children.done', { outcome: 'done', message: 'ok' }),
      },
      work: {
        store: { list: [{ id: 'w-synthetic', ownerAgentId: 'agent-a' }] },
      },
      steering: { review: spy('steering.review', {}), act: spy('steering.act', { outcome: 'done', message: 'ok' }) },
      missionGrants: {
        callerOf: () => ({ id: 'agent-a', name: 'Synthetic PO' }),
        isGranted: () => true,
        inspect: () => {
          calls.push('missionGrants.inspect');
          return [];
        },
        inspectOne: () => {
          calls.push('missionGrants.inspectOne');
          return { missionId: '01SYNTHETICMISSION0001' };
        },
        act: spy('missionGrants.act', { outcome: 'done', message: 'ok' }),
      },
    } as unknown as AgentWranglerApp;
    const auth = recordingAuthorizer(decision);
    const device = { id: 'device-synthetic-1', name: 'Safari on iOS', createdAt: 1, lastSeen: 1, principal: 'local-owner', scope: 'lan' as const };
    const backend = createControlBackend(app, {
      build: 'test',
      appPid: 1,
      startedAt: 0,
      gate: createAccessGate({ authorize: auth.fn }),
      webPair: () => {
        calls.push('webPair');
        return { url: 'https://test-mac.local:1/pair?code=ABCD2345', code: 'ABCD2345', expiresAt: 1 };
      },
      webDevices: {
        list: () => [device],
        revoke: () => {
          calls.push('revoke');
          return device;
        },
      },
    });
    return { backend, calls, auth };
  }

  /** Every method but `describe`, the handshake's build info. A mapped type: a new method must be listed. */
  const METHODS: { [K in Exclude<keyof ControlBackend, 'describe'>]: (b: ControlBackend) => unknown } = {
    status: (b) => b.status(),
    sessions: (b) => b.sessions(),
    session: (b) => b.session(KEY),
    subscribe: (b) => b.subscribe(KEY, 10, () => undefined, () => undefined),
    send: (b) => b.send(KEY, 'synthetic'),
    stop: (b) => b.stop(KEY, false),
    rename: (b) => b.rename(KEY, 'Synthetic name'),
    offer: (b) => b.offer(KEY, [{ kind: 'reply', label: 'Yes', value: 'yes' }]),
    setRead: (b) => b.setRead(KEY, 'reviewed'),
    setParked: (b) => b.setParked(KEY, true),
    projects: (b) => b.projects(),
    proposeTask: (b) => b.proposeTask({ objective: 'synthetic', cwd: '/Users/test/proj' } as never),
    delegate: (b) => b.delegate({ objective: 'synthetic', cwd: '/Users/test/proj' } as never),
    tasks: (b) => b.tasks(),
    proposeAgentMemory: (b) => b.proposeAgentMemory({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, op: 'add', text: 'synthetic' }),
    webLink: (b) => b.webLink(),
    webPair: (b) => b.webPair(),
    webDevices: (b) => b.webDevices(),
    webRevoke: (b) => b.webRevoke('device-s'),
    missions: (b) => b.missions({ all: true }),
    mission: (b) => b.mission({ ref: '0001' }),
    missionAct: (b) => b.missionAct({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: '0001', act: 'cancel' }),
    missionCancel: (b) => b.missionCancel({ ref: '0001' }),
    missionRemove: (b) => b.missionRemove({ ref: '0001' }),
    childSpawn: (b) => b.childSpawn({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, prompt: 'synthetic' }),
    childList: (b) => b.childList({ origin: { provider: 'claude', sessionId: 'synthetic-1' } }),
    childSend: (b) => b.childSend({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: 'kid', text: 'synthetic' }),
    childRead: (b) => b.childRead({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: 'kid' }),
    childStop: (b) => b.childStop({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: 'kid' }),
    childDone: (b) => b.childDone({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: 'kid' }),
    jobCreate: (b) => b.jobCreate({ job: { name: 'synthetic' } }),
    workCreate: (b) => b.workCreate({ agent: 'agent-a', objective: 'synthetic' }),
    workList: (b) => b.workList({}),
    workRead: (b) => b.workRead({ ref: 'w-synthetic' }),
    workUpdate: (b) => b.workUpdate({ ref: 'w-synthetic', state: 'completed' }),
    workLink: (b) => b.workLink({ ref: 'w-synthetic', child: 'kid' }),
    workReport: (b) => b.workReport({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, summary: 'synthetic' }),
    workReview: (b) => b.workReview({ ref: 'w-synthetic' }),
    workAct: (b) => b.workAct({ ref: 'w-synthetic', spec: { action: 'cancel' } }),
  };

  it.each(Object.entries(METHODS))('%s: refused → RPC_UNAUTHORIZED via cli, and nothing ran', async (name, call) => {
    const r = rig('deny');
    let error: unknown;
    try {
      await call(r.backend);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ControlError);
    expect((error as ControlError).code).toBe(RPC_UNAUTHORIZED);
    expect(r.auth.asked).toHaveLength(1);
    // The grant's one mutation is asked as the agent's own principal, never as the owner.
    expect(r.auth.asked[0].ctx).toMatchObject(
      name === 'workReport'
        ? { principal: { id: 'worker:wk-synthetic', kind: 'worker' }, via: 'cli' }
        : name === 'missionAct' || name.startsWith('child')
          ? { principal: { id: 'agent:agent-a', kind: 'agent', agentId: 'agent-a' }, via: 'cli' }
          : { principal: LOCAL_OWNER, via: 'cli' },
    );
    expect(r.calls).toEqual([]);
  });

  it('allowed, mission.act runs as the agent on the resolved mission (unique suffix), as mission.agent', async () => {
    const r = rig('allow');
    await r.backend.missionAct({ origin: { provider: 'claude', sessionId: 'synthetic-1' }, ref: '0001', act: 'finish', how: 'keep' });
    expect(r.calls).toEqual(['missionGrants.act']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([['mission.agent', '01SYNTHETICMISSION0001']]);
  });

  it('allowed, the owner\'s mission cancel is mission.act as the owner, on the resolved mission', async () => {
    const r = rig('allow');
    const out = await r.backend.missionCancel({ ref: '0001' });
    expect(out).toMatchObject({ outcome: 'done', missionId: '01SYNTHETICMISSION0001' });
    expect(r.calls).toEqual(['cancelMission']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([['mission.act', '01SYNTHETICMISSION0001']]);
    expect(r.auth.asked[0].ctx).toMatchObject({ principal: LOCAL_OWNER, via: 'cli' });
  });

  it('allowed, removing a mission that is still running is refused, as mission.act, and deletes nothing', async () => {
    const r = rig('allow');
    const out = await r.backend.missionRemove({ ref: '0001' });
    expect(out).toMatchObject({ outcome: 'refused', missionId: '01SYNTHETICMISSION0001' });
    expect(r.calls).toEqual([]);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([['mission.act', '01SYNTHETICMISSION0001']]);
  });

  it('allowed, pairing and revoking are audited by their own actions, revoke naming the resolved device (#137)', () => {
    const r = rig('allow');
    r.backend.webPair();
    expect(r.backend.webRevoke('device-s').device.id).toBe('device-synthetic-1');
    expect(r.calls).toEqual(['webPair', 'revoke']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([
      ['web.pair.start', undefined],
      ['web.device.revoke', 'device-synthetic-1'],
    ]);
  });

  it('allowed, offer stores the buttons on the resolved session, as session.offer (#231)', () => {
    const r = rig('allow');
    expect(r.backend.offer(KEY, [{ kind: 'run', label: 'Open', value: 'true' }])).toEqual({ count: 1 });
    expect(r.calls).toEqual(['offers.set']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([['session.offer', KEY]]);
  });

  it('allowed, send and stop act on the resolved session', async () => {
    const r = rig('allow');
    await r.backend.send(KEY, 'synthetic');
    await r.backend.stop(KEY, false);
    // Replying and closing are reviewing (#203): the read state hears of both, after the gate.
    // A sent message clears the agent's offered buttons (#231).
    expect(r.calls).toEqual(['handle.send', 'readState.noteSent', 'offers.clear', 'stopSession', 'readState.set']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([
      ['session.send', KEY],
      ['session.close', KEY],
    ]);
  });

  it('allowed, review / unread / snooze are asked as their own actions (#203)', () => {
    const r = rig('allow');
    r.backend.setRead(KEY, 'reviewed');
    r.backend.setRead(KEY, 'unread');
    r.backend.setRead(KEY, 'snoozed', Date.now() + 60_000);
    expect(r.calls).toEqual(['readState.set', 'readState.set', 'readState.set']);
    expect(r.auth.asked.map((a) => a.action)).toEqual(['session.markReviewed', 'session.markUnread', 'session.snooze']);
  });

  it('allowed, park / unpark are asked as their own actions (#210)', () => {
    const r = rig('allow');
    expect(r.backend.setParked(KEY, true)).toEqual({ outcome: 'applied' });
    expect(r.backend.setParked(KEY, false)).toEqual({ outcome: 'applied' });
    expect(r.calls).toEqual(['readState.park', 'readState.unpark']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([
      ['session.park', KEY],
      ['session.unpark', KEY],
    ]);
  });

  it('allowed, rename sets the resolved session\'s nickname and reports what the table shows', () => {
    const r = rig('allow');
    expect(r.backend.rename(KEY, 'Synthetic name')).toEqual({ title: 'Synthetic name' });
    expect(r.calls).toEqual(['nicknames.set']);
    expect(r.auth.asked.map((a) => [a.action, a.resource])).toEqual([['session.rename', KEY]]);
  });
});
