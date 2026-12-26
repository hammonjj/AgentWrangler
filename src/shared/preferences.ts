/**
 * The Preferences window's wire protocol.
 *
 * Separate from `messages.ts` because that file is the two panes' protocol and
 * this is a different document with a different lifetime — it is opened, used
 * and closed, and it never sees a session. It reuses the same preload, so the
 * envelope the panes wrap everything in is deliberately not used here: there is
 * only one thing in this window and nothing to address a message to.
 */

import type { CapabilityCatalogView, ModelPolicyChange } from './orchestration/catalog';
import {
  FIELD_LABEL,
  GLOBAL_POLICY_KEYS,
  checkPolicyEdit,
  policyContextFor,
  routingSettingsValue,
  validateExecutionPolicy,
  type LauncherRoutingMode,
  type StoredAutoOverride,
} from './orchestration/executionPolicy';
import { gateLines, type ComparisonReport, type GateResult } from './orchestration/autoRouting';
import type { SourceStatus } from './orchestration/sourceHealth';
import type { LocalEndpointChange, LocalEndpointView } from './orchestration/localEndpoints';
import type { LocalModelSummary } from './orchestration/localMetrics';
import { EFFORT_LEVELS, type EffortLevel, type ExecutionPolicy } from './orchestration/types';
import { PRICE_FIELDS, type PriceField, type StoredPrice } from './orchestration/modelPrices';
import type { TierListDraftEntry, TierRename } from './orchestration/tierListSave';
import type { OPEN_TAB_MESSAGE, OrchestrationTabTarget } from './orchestration/orchestrationTabs';
import { checkPolicyValues, type AgentPolicyValues, type AgentPolicyView } from './agentPolicy';
import type { MissionGrantAgentView } from './orchestration/missionGrant';
import type { QuickReply } from './replyShortcuts';

export type PreferencesToHost =
  /** The window has rendered and wants the current values. */
  | { type: 'ready' }
  /** One setting changed. Sent per edit; the host is the only store. */
  | { type: 'set'; key: string; value: string | boolean | number }
  /** Put one setting back to the value it ships with. */
  | { type: 'reset'; key: string }
  /**
   * A button was pressed. Not every control in this window is a setting: some
   * things a feature needs are actions — connecting a credential, checking that
   * a connection works — and they belong beside the settings they are about
   * rather than only in a menu.
   */
  | { type: 'action'; id: SettingActionId }
  /** A change to one model's tier, enabled flag or one effort level, or a reset, from Orchestration → Models. */
  | { type: 'modelPolicy'; change: ModelPolicyChange }
  /** One price field of one model, US$ per million tokens; `null` deletes it (`telemetry.prices`). */
  | { type: 'modelPrice'; change: ModelPriceChange }
  /**
   * The whole tier list from Orchestration → Tiers, in one message because the
   * loader takes it all or nothing. `'default'` deletes `orchestration.tiers`.
   * `renames` are applied with it (`planTierListSave`).
   */
  | { type: 'setTierList'; tiers: TierListDraftEntry[] | 'default'; renames: TierRename[] }
  /** Add, remove, turn on or off, key, probe or qualify a local endpoint (#51). */
  | { type: 'localEndpoint'; change: LocalEndpointChange; requestId?: string }
  /**
   * The global routing defaults, whole, from Orchestration → Routing defaults
   * (#40). `overrideGate`: the user pressed "Enable anyway" with the gate's
   * numbers in front of them (#42); only then may `auto` be set over an unmet gate.
   */
  | { type: 'routingPolicy'; mode: LauncherRoutingMode; policy: ExecutionPolicy; overrideGate?: boolean }
  /** Revoke a browser device (#137): its credential stops working and its tabs disconnect. */
  | { type: 'revokeWebDevice'; id: string }
  /** Turn one durable agent's mission grant on or off (agent mission control). Off by default. */
  | { type: 'missionGrant'; agentId: string; enabled: boolean }
  /** One durable agent's policy (#249), whole. `revision`: the one the form was filled from. */
  | { type: 'agentPolicy'; agentId: string; policy: AgentPolicyValues; revision: number }
  /**
   * The pinned reply chips (#231), whole, in order. `'default'` puts the shipped ones back.
   * Checked by `quickRepliesChange`: one bad entry refuses the write.
   */
  | { type: 'quickReplies'; replies: QuickReply[] | 'default' }
  | { type: 'close' };

/** A `missionGrant` message's change, or nothing if it is not well formed. The host still checks the agent exists. */
export function missionGrantChange(message: unknown): { agentId: string; enabled: boolean } | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const m = message as { type?: unknown; agentId?: unknown; enabled?: unknown };
  if (m.type !== 'missionGrant' || typeof m.agentId !== 'string' || m.agentId.length === 0 || m.agentId.length > 64) return undefined;
  if (typeof m.enabled !== 'boolean') return undefined;
  return { agentId: m.agentId, enabled: m.enabled };
}

/** An `agentPolicy` message's change, or why not. Nothing is clamped or filled in. */
export function agentPolicyChange(message: unknown): { agentId: string; values: AgentPolicyValues; revision: number } | { agentId?: string; error: string } {
  const m = (message && typeof message === 'object' ? message : {}) as { type?: unknown; agentId?: unknown; policy?: unknown; revision?: unknown };
  const agentId = typeof m.agentId === 'string' && m.agentId.length > 0 && m.agentId.length <= 64 ? m.agentId : undefined;
  if (m.type !== 'agentPolicy' || !agentId || !Number.isInteger(m.revision)) return { ...(agentId ? { agentId } : {}), error: 'That is not a policy change.' };
  const checked = checkPolicyValues(m.policy);
  return 'error' in checked ? { agentId, error: checked.error } : { agentId, values: checked.values, revision: m.revision as number };
}

/** One browser device in Preferences → Browser (#137). Never a credential. */
export interface WebDeviceView {
  id: string;
  name: string;
  /** `loopback`: a browser on this Mac. `lan`: paired over the home network. `relay`: paired for remote control (#174). */
  scope: 'loopback' | 'lan' | 'relay';
  createdAt: number;
  lastSeen: number;
}

/** What Preferences → Orchestration shows: the catalog, each source's health, and the routing defaults. */
export interface OrchestrationPrefsView {
  catalog: CapabilityCatalogView;
  sources: SourceStatus[];
  /** Local endpoints and what their models have done (#51). */
  local?: {
    endpoints: LocalEndpointView[];
    summaries: LocalModelSummary[];
    /** The OS can encrypt keys; without it no key can be stored. */
    secretsAvailable: boolean;
  };
  /** `telemetry.prices` as stored, half-filled entries included, for the price fields. */
  prices?: Record<string, StoredPrice>;
  /** The global scope of §10.2 as stored (#40). Absent: the host has none to offer. */
  routing?: {
    mode: LauncherRoutingMode;
    policy: ExecutionPolicy;
    ignored: string[];
    /** `auto` was enabled over an unmet gate (#42). */
    autoOverride?: StoredAutoOverride;
    /** Automatic routing's gate, with its numbers (§27.3, #42). */
    gate?: GateResult;
    /** The shadow comparison report (§27.3, #42). */
    report?: ComparisonReport;
  };
}

/** What a routing change needs to know besides the message: the gate now, what is stored, and the time. */
export interface RoutingUpdateContext {
  gate?: GateResult;
  stored?: { mode: LauncherRoutingMode; autoOverride?: StoredAutoOverride };
  now?: number;
}

/**
 * Check the routing defaults a Preferences window sent (#40): the shape, the
 * tier names against the catalog, and a pin at this scope against a cap at
 * this scope — the one conflict the global scope can have on its own. The
 * narrower scopes are checked against it when a mission is recorded. The same
 * function runs in the window, so an error shows the moment a value is set,
 * and in the host, which trusts nothing the window sends.
 */
export function routingPolicyUpdate(
  message: unknown,
  catalog: Pick<CapabilityCatalogView, 'tiers' | 'entries'>,
  ctx: RoutingUpdateContext = {},
): { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[]; needsOverride?: true } {
  if (!message || typeof message !== 'object') return { ok: false, errors: ['not a routing change'] };
  const m = message as { type?: unknown; mode?: unknown; policy?: unknown; overrideGate?: unknown };
  if (m.type !== 'routingPolicy' || (m.mode !== 'manual' && m.mode !== 'assisted' && m.mode !== 'auto')) return { ok: false, errors: ['not a routing change'] };
  const parsed = validateExecutionPolicy(m.policy ?? {}, { tiers: catalog.tiers, allowed: GLOBAL_POLICY_KEYS });
  if (!parsed.ok) return { ok: false, errors: parsed.errors.map((e) => `${FIELD_LABEL[e.path] ?? e.path}: ${e.message}`) };
  const conflicts = checkPolicyEdit([], 'global', parsed.policy, policyContextFor(catalog));
  if (conflicts.length > 0) return { ok: false, errors: conflicts.map((c) => c.message) };
  if (m.mode !== 'auto') return { ok: true, value: routingSettingsValue(m.mode, parsed.policy) };
  // `auto` (§27.3, #42): with the gate met, as is. Over an unmet gate, only by
  // an explicit override with the numbers shown — or an override that already
  // stands, so editing a cap while on `auto` does not ask again.
  if (ctx.gate?.met) return { ok: true, value: routingSettingsValue('auto', parsed.policy) };
  const standing = ctx.stored?.mode === 'auto' ? ctx.stored.autoOverride : undefined;
  if (standing) return { ok: true, value: routingSettingsValue('auto', parsed.policy, standing) };
  const shown = ctx.gate ? gateLines(ctx.gate) : ['✗ The gate could not be read'];
  if (m.overrideGate === true) return { ok: true, value: routingSettingsValue('auto', parsed.policy, { at: ctx.now ?? Date.now(), shown }) };
  return { ok: false, needsOverride: true, errors: ['Automatic routing’s gate is not met:', ...shown] };
}

/**
 * A `modelPolicy` message's change, or nothing if it is not well formed. The
 * host still checks the key and tier against the catalog; this only refuses
 * shapes no Preferences window sends.
 */
export function modelPolicyChange(message: unknown): ModelPolicyChange | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const m = message as { type?: unknown; change?: unknown };
  if (m.type !== 'modelPolicy' || !m.change || typeof m.change !== 'object') return undefined;
  const c = m.change as Record<string, unknown>;
  if (typeof c.key !== 'string' || c.key === '') return undefined;
  const out: ModelPolicyChange = { key: c.key };
  if (c.tier === null || (typeof c.tier === 'string' && c.tier !== '')) out.tier = c.tier as string | null;
  else if (c.tier !== undefined) return undefined;
  if (typeof c.enabled === 'boolean') out.enabled = c.enabled;
  else if (c.enabled !== undefined) return undefined;
  if (c.reset === 'tier' || c.reset === 'enabled' || c.reset === 'all') out.reset = c.reset;
  else if (c.reset !== undefined) return undefined;
  if (c.effort !== undefined) {
    const e = c.effort as { level?: unknown; native?: unknown } | null;
    if (!e || typeof e !== 'object' || typeof e.level !== 'string' || !(EFFORT_LEVELS as readonly string[]).includes(e.level)) return undefined;
    if (typeof e.native !== 'string' || e.native === '') return undefined;
    out.effort = { level: e.level as EffortLevel, native: e.native };
  }
  if (out.tier === undefined && out.enabled === undefined && out.reset === undefined && out.effort === undefined) return undefined;
  return out;
}

/** One price field of one model. */
export interface ModelPriceChange {
  /** The catalog key (`<source>:<resolved id>`); the host finds the price table's key from it. */
  key: string;
  field: PriceField;
  usdPerMTok: number | null;
}

/**
 * A `modelPrice` message's change, or nothing if it is not well formed. The
 * value is only checked for being a number or null here: the host refuses a
 * negative one (`priceValueError`) with a reply the field shows, and checks
 * the key against the catalog.
 */
export function modelPriceChange(message: unknown): ModelPriceChange | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const m = message as { type?: unknown; change?: unknown };
  if (m.type !== 'modelPrice' || !m.change || typeof m.change !== 'object') return undefined;
  const c = m.change as Record<string, unknown>;
  if (typeof c.key !== 'string' || c.key === '') return undefined;
  if (!(PRICE_FIELDS as readonly unknown[]).includes(c.field)) return undefined;
  if (c.usdPerMTok !== null && typeof c.usdPerMTok !== 'number') return undefined;
  return { key: c.key, field: c.field as PriceField, usdPerMTok: c.usdPerMTok as number | null };
}

/** A `revokeWebDevice` message's id, or nothing if it is not well formed (#137). */
export function revokeWebDeviceId(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const m = message as { type?: unknown; id?: unknown };
  if (m.type !== 'revokeWebDevice' || typeof m.id !== 'string' || m.id.length === 0 || m.id.length > 64) return undefined;
  return m.id;
}

/** The actions Preferences can invoke. A closed set: the host switches on it. */
export type SettingActionId = RelayActionId;


/** The actions remote control over the relay owns (#173, #187); the rest are the app's. */
export type RelayActionId = 'connectRelay' | 'setRelayPassword' | 'clearRelayPassword' | 'pairRelayDevice' | 'testRelayPush' | 'disconnectRelay';

const RELAY_ACTION_IDS: RelayActionId[] = ['connectRelay', 'setRelayPassword', 'clearRelayPassword', 'pairRelayDevice', 'testRelayPush', 'disconnectRelay'];

export const SETTING_ACTION_IDS: SettingActionId[] = [
  ...RELAY_ACTION_IDS,
];

export function isRelayActionId(id: SettingActionId): id is RelayActionId {
  return (RELAY_ACTION_IDS as string[]).includes(id);
}

export function isSettingActionId(value: unknown): value is SettingActionId {
  return typeof value === 'string' && (SETTING_ACTION_IDS as string[]).includes(value);
}

/**
 * What a setting is doing right now, shown read-only under it: the addresses
 * `web.lan.enabled` is bound to, for one (#136). Not a value and never written.
 */
export interface SettingStatus {
  ok: boolean;
  lines: string[];
}

export type HostToPreferences =
  | {
      type: 'values';
      /** Every setting the app offers, keyed without the `agentWrangler.` prefix. */
      values: Record<string, string | boolean | number>;
    }
  /** Every setting's current status, by key. A key that is absent has none. */
  | { type: 'status'; status: Record<string, SettingStatus> }
  /** The browser devices (#137), whole, whenever one is added, seen or revoked. */
  | { type: 'webDevices'; devices: WebDeviceView[] }
  /** Every durable agent and whether its mission grant is on, whenever one changes. `error`: the last change was refused. */
  | { type: 'missionGrants'; agents: MissionGrantAgentView[]; error?: string }
  /** Every durable agent's policy (#249), whenever one changes. `error`: the last change was refused. */
  | { type: 'agentPolicies'; agents: AgentPolicyView[]; error?: string }
  /** The pinned reply chips (#231) as stored, whenever they change. `error`: the last write was refused. */
  | { type: 'quickReplies'; replies: QuickReply[]; error?: string }
  /**
   * What an action did, shown in the window that asked rather than in a dialog
   * over it. A check with six separate results is a thing to read next to the
   * fields it is about, not a modal to dismiss.
   */
  | { type: 'actionResult'; id: SettingActionId; ok: boolean; lines: string[]; busy?: false }
  /** The action has started; the button says so and cannot be pressed twice. */
  | { type: 'actionBusy'; id: SettingActionId }
  /** The model catalog changed, or the window just opened. */
  | { type: 'orchestration'; view: OrchestrationPrefsView }
  /** What a local endpoint change did, shown beside the endpoints. */
  | { type: 'localEndpointResult'; ok: boolean; lines: string[]; requestId?: string }
  /** A `set` or `reset` was refused or failed to write (#153); the values push that follows restores the field. */
  | { type: 'settingRejected'; key: string; error: string }
  /** The routing defaults the window sent were saved, or refused and why (#40). */
  | { type: 'routingResult'; ok: boolean; errors: string[]; needsOverride?: boolean }
  /**
   * A model policy or price write was refused, and why; shown beside the
   * control that sent it (`field`: `tier`, `enabled`, `effort:<level>`,
   * `price:<field>`, `reset`). `ok` clears an earlier refusal.
   */
  | { type: 'orchestrationWriteResult'; key: string; field: string; ok: boolean; error?: string }
  /** The tier list was saved, or refused and why. */
  | { type: 'tierListResult'; ok: boolean; errors: string[] }
  /** Open Orchestration on a tab, optionally focusing one model on the Models tab. */
  | ({ type: typeof OPEN_TAB_MESSAGE } & OrchestrationTabTarget);

/**
 * What a `set` or `reset` should actually write, or nothing.
 *
 * Separated from the page because it is the part with rules in it, and the
 * part every host must apply the same way. The rules: only a declared key, only
 * a value of that key's declared type, and `reset` writes `undefined` — which
 * removes the key, so the default keeps coming from the declaration rather than
 * being copied into the file. That last one is what makes a changed default
 * reach someone who once pressed Reset.
 *
 * A message that fails any of this is not a person changing a setting. It is a
 * stale document, or something else that reached the channel, and it does not
 * get to write.
 */
export function settingUpdate(
  message: PreferencesToHost,
  specFor: (key: string) => { key: string; type: 'string' | 'boolean' | 'number'; enum?: string[]; minimum?: number; maximum?: number } | undefined,
): { key: string; value: string | boolean | number | undefined } | undefined {
  if (!message || typeof message !== 'object') return undefined;
  if (message.type === 'reset') {
    const spec = typeof message.key === 'string' ? specFor(message.key) : undefined;
    return spec ? { key: spec.key, value: undefined } : undefined;
  }
  if (message.type !== 'set') return undefined;
  const spec = typeof message.key === 'string' ? specFor(message.key) : undefined;
  if (!spec || typeof message.value !== spec.type) return undefined;
  // The page checks these too, but a browser is a client the host does not trust (#135).
  if (typeof message.value === 'number') {
    if (!Number.isFinite(message.value)) return undefined;
    if (spec.minimum !== undefined && message.value < spec.minimum) return undefined;
    if (spec.maximum !== undefined && message.value > spec.maximum) return undefined;
  }
  if (typeof message.value === 'string' && spec.enum && !spec.enum.includes(message.value)) return undefined;
  return { key: spec.key, value: message.value };
}
