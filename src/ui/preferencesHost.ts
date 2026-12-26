/**
 * The host end of Preferences (#135): what the `#/preferences` route of the
 * browser workbench is served by.
 *
 * It is written against a `PaneChannel` (the `preferences` envelope on each
 * browser connection's WebSocket), so every client shares every rule below:
 * which messages write, how a setting is checked, what an action reports, how
 * the orchestration view and the device list reach the page. What differs is
 * only who is on the other end, and that is the `RequestContext` it acts as.
 *
 * Every message is one request, classified by `preferencesRequest` and admitted
 * through the access gate (#123) before anything it asks for runs, the same as
 * `DashboardHost` does. A message that gets past the gate is then still
 * checked for shape: a browser is a client the host does not trust.
 *
 * Secrets never travel in this protocol's replies. A local endpoint's key is
 * asked for by a prompt to the client that pressed the button (#126), and goes
 * to the host's secret store; the view says only whether one is set.
 */
import type { AccessRequest, BoundAccess, ResourceRef } from '../core/access';
import { type Disposable } from '../core/events';
import { runInRequest } from '../core/requestScope';
import type { HostSettings } from '../host/hostServices';
import type { ModelPolicyChange } from '../shared/orchestration/catalog';
import { localEndpointChange, type LocalEndpointChange } from '../shared/orchestration/localEndpoints';
import { tierListMessage, type TierListDraftEntry, type TierRename } from '../shared/orchestration/tierListSave';
import {
  isSettingActionId,
  missionGrantChange,
  agentPolicyChange,
  modelPolicyChange,
  modelPriceChange,
  type ModelPriceChange,
  revokeWebDeviceId,
  routingPolicyUpdate,
  settingUpdate,
  type HostToPreferences,
  type OrchestrationPrefsView,
  type PreferencesToHost,
  type SettingActionId,
  type SettingStatus,
  type WebDeviceView,
} from '../shared/preferences';
import { SETTINGS } from '../shared/settings';
import { QUICK_REPLIES_KEY, quickRepliesChange, quickRepliesOf } from '../shared/replyShortcuts';
import type { AgentPolicyValues, AgentPolicyView } from '../shared/agentPolicy';
import type { MissionGrantAgentView } from '../shared/orchestration/missionGrant';
import type { PaneChannel } from './paneChannel';

/**
 * What Preferences reads and calls on the app. One per process, shared by
 * every browser connection; built by `createPreferencesBackend`
 * (`src/app/preferencesBackend.ts`).
 */
export interface PreferencesBackend {
  settings: HostSettings;
  log(message: string): void;
  /** Run one of the page's buttons. Absent: nothing to run. */
  runAction?(id: SettingActionId): Promise<{ ok: boolean; lines: string[] }>;
  /** Read-only status lines under settings (the LAN addresses, #136), and when they change. */
  status?: {
    read(): Record<string, SettingStatus>;
    onDidChange(listener: () => void): Disposable;
  };
  /**
   * Browser devices under Preferences → Browser (#137), with Revoke. The host
   * authorises the revocation before calling this; this only does it.
   */
  webDevices?: {
    list(): WebDeviceView[];
    revoke(id: string): void;
    onDidChange(listener: () => void): Disposable;
  };
  /**
   * Agent mission control: every durable agent's grant, off by default. The
   * host authorises `mission.grant` before calling `set`; this only does it.
   */
  /** What each durable agent may do on its own (#249). The host authorises `agent.policy` before calling `set`. */
  agentPolicies?: {
    list(): AgentPolicyView[];
    set(agentId: string, values: AgentPolicyValues, revision: number): { ok: true } | { ok: false; error: string };
    onDidChange(listener: () => void): Disposable;
  };
  missionGrants?: {
    list(): MissionGrantAgentView[];
    set(agentId: string, enabled: boolean): { ok: true } | { ok: false; error: string };
    onDidChange(listener: () => void): Disposable;
  };
  /** Orchestration → tier map. Absent: the section says there is nothing to show. */
  orchestration?: {
    view(): OrchestrationPrefsView;
    onDidChange(listener: () => void): Disposable;
    setPolicy(change: ModelPolicyChange): Promise<{ ok: true } | { ok: false; error: string }>;
    /** One price field of one model. Absent: the Models tab cannot edit prices. */
    setPrice?(change: ModelPriceChange): Promise<{ ok: true } | { ok: false; error: string }>;
    /** Replace the tier list, carrying renames over as aliases. */
    setTierList?(change: { tiers: TierListDraftEntry[] | 'default'; renames: TierRename[] }): Promise<{ ok: true } | { ok: false; errors: string[] }>;
    /** Orchestration → Local endpoints (#51). */
    localEndpoint?(change: LocalEndpointChange): Promise<{ ok: boolean; lines: string[] }>;
    /** Write the global routing defaults (#40), already checked by `routingPolicyUpdate`. */
    setRouting?(value: Record<string, unknown>): Promise<void>;
  };
}

export interface PreferencesHostOptions {
  /** `close` was sent: the window closes itself. A browser page navigates on its own and never sends it. */
  onClose?(): void;
}

const BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));

const setting = (id: string): ResourceRef => ({ kind: 'setting', id });

/** A setting key as a resource: only one that is declared, so a made-up string is never written to the audit log. */
function settingKeyRef(key: unknown): ResourceRef {
  return setting(typeof key === 'string' && BY_KEY.has(key) ? key : 'unknown');
}

/**
 * What a Preferences message asks to do, for `authorize`. Exhaustive: a
 * message type added to `PreferencesToHost` without a line here is a compile
 * error. A type a page made up is authorised as a settings write, so its
 * refusal is audited, and then matches nothing in `dispatch`.
 */
export function preferencesRequest(m: PreferencesToHost): AccessRequest {
  switch (m.type) {
    case 'ready':
    case 'close':
      return { action: 'view.read' };
    case 'set':
    case 'reset':
      return { action: 'settings.write', resource: settingKeyRef(m.key) };
    case 'action':
      // Connect and disconnect store and forget a credential; the test reaches out. All are settings work.
      return { action: 'settings.write', resource: setting(isSettingActionId(m.id) ? `action.${m.id}` : 'action.unknown') };
    case 'modelPolicy':
    case 'modelPrice':
    case 'setTierList':
      return { action: 'settings.write', resource: setting('orchestration.models') };
    case 'localEndpoint':
      return { action: 'settings.write', resource: setting('orchestration.localEndpoints') };
    case 'routingPolicy':
      return { action: 'settings.write', resource: setting('orchestration.routing') };
    case 'revokeWebDevice': {
      const id = revokeWebDeviceId(m);
      return { action: 'web.device.revoke', resource: id ? { kind: 'device', id } : undefined };
    }
    case 'missionGrant': {
      const change = missionGrantChange(m);
      return { action: 'mission.grant', resource: change ? { kind: 'agent', id: change.agentId } : undefined };
    }
    case 'agentPolicy': {
      const { agentId } = agentPolicyChange(m);
      return { action: 'agent.policy', resource: agentId ? { kind: 'agent', id: agentId } : undefined };
    }
    case 'quickReplies':
      return { action: 'settings.write', resource: setting(QUICK_REPLIES_KEY) };
    default: {
      const unknown: never = m;
      void unknown;
      return { action: 'settings.write' };
    }
  }
}

export class PreferencesHost implements Disposable {
  private readonly subs: Disposable[] = [];
  /** The page has said `ready`: until then it has no use for pushes. */
  private active = false;
  private disposed = false;
  /** The action in flight, if any; `runAction` refuses another until it ends. */
  private runningAction: SettingActionId | undefined;

  constructor(
    private readonly channel: PaneChannel,
    private readonly backend: PreferencesBackend,
    private readonly access: BoundAccess,
    private readonly opts: PreferencesHostOptions = {},
  ) {
    this.subs.push(channel.onDidReceiveMessage((m: unknown) => this.onMessage(m as PreferencesToHost)));
    // A setting changed elsewhere — the dashboard's Codex-subagents checkbox, another
    // browser — has to reach an open page, or it shows a value that is no longer true
    // and writing anything else puts the stale one back.
    this.subs.push(backend.settings.onDidChange(() => this.push()));
    // The catalog changes when a CLI reports its models, when a usage read lands,
    // and when a tier is changed here: all of it belongs on screen.
    if (backend.orchestration) this.subs.push(backend.orchestration.onDidChange(() => this.pushOrchestration()));
    if (backend.status) this.subs.push(backend.status.onDidChange(() => this.pushStatus()));
    if (backend.webDevices) this.subs.push(backend.webDevices.onDidChange(() => this.pushWebDevices()));
    if (backend.missionGrants) this.subs.push(backend.missionGrants.onDidChange(() => this.pushMissionGrants()));
    if (backend.agentPolicies) this.subs.push(backend.agentPolicies.onDidChange(() => this.pushAgentPolicies()));
  }

  private pushAgentPolicies(error?: string): void {
    if (!this.active || !this.backend.agentPolicies) return;
    this.post({ type: 'agentPolicies', agents: this.backend.agentPolicies.list(), ...(error ? { error } : {}) });
  }

  private pushMissionGrants(error?: string): void {
    if (!this.active || !this.backend.missionGrants) return;
    this.post({ type: 'missionGrants', agents: this.backend.missionGrants.list(), ...(error ? { error } : {}) });
  }

  dispose(): void {
    this.disposed = true;
    for (const s of this.subs) s.dispose();
    this.subs.length = 0;
  }

  /** Authorised here, before anything it asks for runs. */
  private onMessage(m: PreferencesToHost): void {
    if (this.disposed || !m || typeof m !== 'object') return;
    const req = preferencesRequest(m);
    if (!this.access.gate.admit(this.access.context, req.action, req.resource)) return;
    // As this page's client: the prompts and toasts it causes (a local endpoint's key)
    // go back to it, however many awaits later (#126).
    runInRequest(this.access.context, () => this.dispatch(m));
  }

  private dispatch(message: PreferencesToHost): void {
    const { backend } = this;
    if (message.type === 'ready') {
      this.active = true;
      this.push();
      this.pushStatus();
      this.pushWebDevices();
      this.pushOrchestration();
      this.pushMissionGrants();
      this.pushAgentPolicies();
      return;
    }
    if (message.type === 'agentPolicy') {
      const change = agentPolicyChange(message);
      const r = !backend.agentPolicies
        ? undefined
        : 'error' in change
          ? { ok: false as const, error: change.error }
          : backend.agentPolicies.set(change.agentId, change.values, change.revision);
      if (!r?.ok) backend.log(`preferences: refused an agent policy change${r ? `: ${r.error}` : ''}`);
      // A successful change was pushed by onDidChange; a refusal is pushed here, with why.
      if (r && !r.ok) this.pushAgentPolicies(r.error);
      return;
    }
    if (message.type === 'quickReplies') {
      // `'default'` removes the key, so the shipped chips keep coming from the code.
      const replies = message.replies === 'default' ? 'default' : quickRepliesChange(message.replies);
      if (!replies) {
        backend.log('preferences: refused a quick reply list');
        this.pushQuickReplies('Not saved: every chip needs a label (up to 40 characters) and a message, and conditions must be paths inside the project.');
        return;
      }
      backend.settings
        .update(QUICK_REPLIES_KEY, replies === 'default' ? undefined : replies)
        .catch((err: unknown) => {
          backend.log(`preferences: could not write ${QUICK_REPLIES_KEY}: ${String(err)}`);
          this.pushQuickReplies(`Could not save: ${err instanceof Error ? err.message : String(err)}`);
        });
      return;
    }
    if (message.type === 'missionGrant') {
      const change = missionGrantChange(message);
      if (!change || !backend.missionGrants) {
        backend.log('preferences: refused a mission grant change');
        return;
      }
      const r = backend.missionGrants.set(change.agentId, change.enabled);
      if (!r.ok) backend.log(`preferences: refused a mission grant change: ${r.error}`);
      this.pushMissionGrants(r.ok ? undefined : r.error);
      return;
    }
    if (message.type === 'close') {
      this.opts.onClose?.();
      return;
    }
    if (message.type === 'revokeWebDevice') {
      const id = revokeWebDeviceId(message);
      if (!id || !backend.webDevices) {
        backend.log('preferences: refused a device revocation');
        return;
      }
      backend.webDevices.revoke(id);
      this.pushWebDevices();
      return;
    }
    if (message.type === 'modelPolicy') {
      // Same rule as settings: a shape no page sends does not get to write,
      // and the catalog then refuses a key or tier it does not know.
      const change = modelPolicyChange(message);
      if (!change || !backend.orchestration) {
        backend.log('preferences: refused a model policy change');
        return;
      }
      const field = change.effort ? `effort:${change.effort.level}` : change.reset ? 'reset' : change.tier !== undefined ? 'tier' : 'enabled';
      void backend.orchestration
        .setPolicy(change)
        .then((r) => {
          if (!r.ok) backend.log(`preferences: refused model policy for ${change.key}: ${r.error}`);
          this.post({ type: 'orchestrationWriteResult', key: change.key, field, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
        })
        .catch((err) => {
          backend.log(`preferences: model policy failed: ${String(err)}`);
          this.post({ type: 'orchestrationWriteResult', key: change.key, field, ok: false, error: String(err) });
        })
        // The full state after every write, whether it landed or not.
        .finally(() => this.pushOrchestration());
      return;
    }
    if (message.type === 'setTierList') {
      const change = tierListMessage(message);
      const run = backend.orchestration?.setTierList;
      if (!change || !run) {
        backend.log('preferences: refused a tier list');
        this.post({ type: 'tierListResult', ok: false, errors: ['The tier list could not be read.'] });
        return;
      }
      void run(change)
        .then((r) => {
          if (!r.ok) backend.log(`preferences: refused a tier list: ${r.errors.join('; ')}`);
          this.post({ type: 'tierListResult', ok: r.ok, errors: r.ok ? [] : r.errors });
        })
        .catch((err) => this.post({ type: 'tierListResult', ok: false, errors: [String(err)] }))
        .finally(() => this.pushOrchestration());
      return;
    }
    if (message.type === 'modelPrice') {
      const change = modelPriceChange(message);
      const run = backend.orchestration?.setPrice;
      if (!change || !run) {
        backend.log('preferences: refused a model price change');
        return;
      }
      const field = `price:${change.field}`;
      void run(change)
        .then((r) => {
          if (!r.ok) backend.log(`preferences: refused price for ${change.key}: ${r.error}`);
          this.post({ type: 'orchestrationWriteResult', key: change.key, field, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
        })
        .catch((err) => this.post({ type: 'orchestrationWriteResult', key: change.key, field, ok: false, error: String(err) }))
        .finally(() => this.pushOrchestration());
      return;
    }
    if (message.type === 'localEndpoint') {
      const change = localEndpointChange((message as { change?: unknown }).change);
      const run = backend.orchestration?.localEndpoint;
      if (!change || !run) {
        backend.log('preferences: refused a local endpoint change');
        return;
      }
      // The page's id comes back on the answer, so it knows which of its pending buttons to free (#152).
      const raw = (message as { requestId?: unknown }).requestId;
      const requestId = typeof raw === 'string' && raw.length > 0 && raw.length <= 64 ? raw : undefined;
      const tag = requestId ? { requestId } : {};
      void run(change)
        .then((r) => this.post({ type: 'localEndpointResult', ok: r.ok, lines: r.lines, ...tag }))
        .catch((err) => this.post({ type: 'localEndpointResult', ok: false, lines: [`✗  ${String(err)}`], ...tag }))
        .finally(() => this.pushOrchestration());
      return;
    }
    if (message.type === 'routingPolicy') {
      // Checked again here with the same rules the page used: a shape, a
      // tier or a pin-above-cap it let through does not get to write.
      const orch = backend.orchestration;
      if (!orch?.setRouting) {
        backend.log('preferences: refused routing defaults (orchestration unavailable)');
        return;
      }
      // The gate is read fresh here (#42): the page's copy may be stale, and `auto` over an unmet gate needs an explicit override.
      const view = orch.view();
      const update = routingPolicyUpdate(message, view.catalog, {
        gate: view.routing?.gate,
        stored: view.routing ? { mode: view.routing.mode, autoOverride: view.routing.autoOverride } : undefined,
        now: Date.now(),
      });
      if (!update.ok) {
        backend.log(`preferences: refused routing defaults: ${update.errors.join('; ')}`);
        this.post({ type: 'routingResult', ok: false, errors: update.errors, ...(update.needsOverride ? { needsOverride: true } : {}) });
        return;
      }
      if ((message as { overrideGate?: unknown }).overrideGate === true && !view.routing?.gate?.met) {
        backend.log('preferences: automatic routing enabled over an unmet gate (override, numbers shown)');
      }
      void orch
        .setRouting(update.value)
        .then(() => this.post({ type: 'routingResult', ok: true, errors: [] }))
        .catch((e) => this.post({ type: 'routingResult', ok: false, errors: [String(e)] }))
        .finally(() => this.pushOrchestration());
      return;
    }
    if (message.type === 'action') {
      void this.runAction(message.id);
      return;
    }

    // The rules live in `settingUpdate`, in shared, where they can be tested
    // without a page: only a declared key, only its declared type and range,
    // and reset removes rather than overwrites. Anything else is not a person
    // changing a setting and does not get to write.
    const update = settingUpdate(message, (key) => BY_KEY.get(key));
    if (!update) {
      const key = String((message as { key?: unknown }).key).slice(0, 80);
      backend.log(`preferences: refused ${key}`);
      // The page shows what it asked for; say what is true.
      this.post({ type: 'settingRejected', key, error: 'That value is not allowed for this setting.' });
      this.push();
      return;
    }
    backend.settings.update(update.key, update.value).catch((err: unknown) => {
      backend.log(`preferences: could not write ${update.key}: ${String(err)}`);
      this.post({ type: 'settingRejected', key: update.key, error: `Could not save: ${err instanceof Error ? err.message : String(err)}` });
      this.push();
    });
  }

  /**
   * Run a button and report back into the page.
   *
   * The id is checked against the closed set rather than trusted: this arrives
   * over the same channel as everything else, and "run whatever it says" is not
   * a thing a page should be able to ask for.
   */
  private async runAction(id: unknown): Promise<void> {
    if (!isSettingActionId(id)) {
      this.backend.log(`preferences: refused action ${String(id).slice(0, 40)}`);
      return;
    }
    if (!this.backend.runAction) return;
    // One at a time (#153): a second press while one runs would start a second token prompt or test.
    if (this.runningAction) {
      this.backend.log(`preferences: ignored ${id} while ${this.runningAction} is running`);
      return;
    }
    this.runningAction = id;
    this.post({ type: 'actionBusy', id });
    try {
      const result = await this.backend.runAction(id);
      this.post({ type: 'actionResult', id, ok: result.ok, lines: result.lines });
    } catch (err) {
      this.post({ type: 'actionResult', id, ok: false, lines: [`✗  ${String(err)}`] });
    } finally {
      this.runningAction = undefined;
    }
    // Connecting or disconnecting changes what the rest of the page should
    // say about itself, and a token is not a setting, so nothing else would.
    this.push();
  }

  private post(message: HostToPreferences): void {
    if (this.disposed) return;
    void this.channel.postMessage(message);
  }

  private push(): void {
    if (!this.active) return;
    const values: Record<string, string | boolean | number> = {};
    for (const spec of SETTINGS) values[spec.key] = this.backend.settings.get(spec.key, spec.default);
    this.post({ type: 'values', values });
    this.pushQuickReplies();
  }

  /** The pinned chips (#231): not a declared setting (a list), so pushed on their own. */
  private pushQuickReplies(error?: string): void {
    if (!this.active) return;
    const replies = quickRepliesOf(this.backend.settings.get<unknown>(QUICK_REPLIES_KEY, undefined));
    this.post({ type: 'quickReplies', replies, ...(error ? { error } : {}) });
  }

  private pushStatus(): void {
    if (!this.active || !this.backend.status) return;
    this.post({ type: 'status', status: this.backend.status.read() });
  }

  private pushWebDevices(): void {
    if (!this.active || !this.backend.webDevices) return;
    this.post({ type: 'webDevices', devices: this.backend.webDevices.list() });
  }

  private pushOrchestration(): void {
    if (!this.active || !this.backend.orchestration) return;
    this.post({ type: 'orchestration', view: this.backend.orchestration.view() });
  }
}
