/**
 * Incremental table snapshots (#246; `docs/plans/project-workspaces.md` §8).
 *
 * The daemon builds the whole table as before and each connection sends only what differs from
 * what that connection was last sent. The page puts the whole snapshot back together, so nothing
 * above the web shim knows. Two halves:
 *
 * - `TableSender` (daemon, one per connection): nothing sent yet, or asked again, means a full
 *   snapshot. After that a `snapshotDelta`: changed sections, and for the keyed lists only the
 *   changed fields of changed items. There is no history and no replay.
 * - `TableReceiver` (page): applies deltas in the order of `seq`. A repeat is ignored; a gap, or
 *   a delta it cannot apply, asks for a full snapshot (`resync`).
 *
 * **Priority first.** When a lot is owed (a new connection, mostly), it goes in two messages: the
 * priority projection (live rows, projects, attention) marked `partial`, then the rest (ended
 * rows, agent history and memory, jobs, folders, usage).
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */

type Body = Record<string, unknown>;
type Item = Record<string, unknown>;

/** The lists sent item by item, and what identifies an item. Every other field is sent whole. */
export const KEYED_LISTS: Readonly<Record<string, string>> = { sessions: 'key', agents: 'id', jobs: 'id', workspaces: 'id', projects: 'dir' };

/** What the priority projection holds: attention, approvals, active work and projects. */
export const PRIORITY_SECTIONS: readonly string[] = ['type', 'sessions', 'workspaces', 'hooks', 'inbox', 'columns', 'scanning', 'work'];

/** The clock: it is on every message and never counts as a change. */
const CLOCK = 'nowMs';

/** Split only when what can wait is at least this long as JSON: below it one message is as quick. */
export const DEFER_MIN_CHARS = 8 * 1024;

export interface ListDelta {
  /** New items, whole. */
  put?: Item[];
  /** Changed items: id, the fields that changed, the fields that went. */
  patch?: [string, Item, string[]?][];
  /** The new order, when it differs: a number is that position in the old list, a string a new id. Ids not named are gone. */
  order?: (number | string)[];
}

export interface SnapshotDelta {
  type: 'snapshotDelta';
  nowMs?: number;
  set?: Body;
  drop?: string[];
  lists?: Record<string, ListDelta>;
  /** Only the priority part of the new state: the rest follows. */
  partial?: true;
}

/** One item: each field as JSON. */
type Fields = Map<string, string>;
interface List {
  ids: string[];
  items: Map<string, Fields>;
}
/** A snapshot as JSON strings, taken at send time: objects the daemon goes on changing cannot alter it. */
export interface TableIndex {
  sections: Map<string, string>;
  lists: Map<string, List>;
}

function itemFields(item: Item): Fields {
  const fields: Fields = new Map();
  for (const name of Object.keys(item)) {
    const json = JSON.stringify(item[name]) as string | undefined;
    if (json !== undefined) fields.set(name, json);
  }
  return fields;
}

/** Undefined when an item has no id of its own, or shares one: the list is then sent whole. */
function indexList(value: unknown, idField: string): List | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: List = { ids: [], items: new Map() };
  for (const item of value as unknown[]) {
    const id = item && typeof item === 'object' ? (item as Item)[idField] : undefined;
    if (typeof id !== 'string' || list.items.has(id)) return undefined;
    list.ids.push(id);
    list.items.set(id, itemFields(item as Item));
  }
  return list;
}

export function indexTable(body: object): TableIndex {
  const index: TableIndex = { sections: new Map(), lists: new Map() };
  for (const [name, value] of Object.entries(body)) {
    if (name === CLOCK) continue;
    const list = KEYED_LISTS[name] ? indexList(value, KEYED_LISTS[name]) : undefined;
    if (list) index.lists.set(name, list);
    else {
      const json = JSON.stringify(value) as string | undefined;
      if (json !== undefined) index.sections.set(name, json);
    }
  }
  return index;
}

/** Everything the index says, as one string to digest. */
export function indexText(index: TableIndex): string {
  const out: string[] = [];
  for (const [name, json] of index.sections) out.push(name, json);
  for (const [name, list] of index.lists) {
    out.push(name);
    for (const id of list.ids) {
      out.push('\u0001', id);
      for (const [field, json] of list.items.get(id)!) out.push(field, json);
    }
  }
  return out.join('\u0000');
}

const parseFields = (fields: Fields): Item => Object.fromEntries([...fields].map(([name, json]) => [name, JSON.parse(json) as unknown]));

function diffList(from: List, to: List): ListDelta | undefined {
  const delta: ListDelta = {};
  for (const id of to.ids) {
    const next = to.items.get(id)!;
    const prev = from.items.get(id);
    if (!prev) {
      (delta.put ??= []).push(parseFields(next));
      continue;
    }
    const set: Item = {};
    let changed = false;
    for (const [field, json] of next) {
      if (prev.get(field) === json) continue;
      set[field] = JSON.parse(json) as unknown;
      changed = true;
    }
    const gone = [...prev.keys()].filter((field) => !next.has(field));
    if (changed || gone.length > 0) (delta.patch ??= []).push(gone.length > 0 ? [id, set, gone] : [id, set]);
  }
  if (from.ids.length !== to.ids.length || from.ids.some((id, i) => to.ids[i] !== id)) {
    const at = new Map(from.ids.map((id, i) => [id, i]));
    delta.order = to.ids.map((id) => at.get(id) ?? id);
  }
  return delta.put || delta.patch || delta.order ? delta : undefined;
}

export function diffTable(from: TableIndex, to: TableIndex): SnapshotDelta {
  const delta: SnapshotDelta = { type: 'snapshotDelta' };
  for (const [name, json] of to.sections) {
    if (from.sections.get(name) !== json) (delta.set ??= {})[name] = JSON.parse(json) as unknown;
  }
  for (const [name, list] of to.lists) {
    const prev = from.lists.get(name);
    if (!prev) {
      (delta.set ??= {})[name] = list.ids.map((id) => parseFields(list.items.get(id)!));
      continue;
    }
    const changed = diffList(prev, list);
    if (changed) (delta.lists ??= {})[name] = changed;
  }
  for (const name of [...from.sections.keys(), ...from.lists.keys()]) {
    if (!to.sections.has(name) && !to.lists.has(name)) (delta.drop ??= []).push(name);
  }
  return delta;
}

const isEnded = (fields: Fields | undefined) => fields?.get('status') === '"ended"';

/**
 * `prev` (nothing: a new connection) brought up to date in the priority projection only. A row is
 * priority while it is live, or was when last sent (that it ended is news). Other ended rows stay
 * as they were until the rest arrives.
 */
export function priorityOverlay(prev: TableIndex | undefined, next: TableIndex): TableIndex {
  const mid: TableIndex = { sections: new Map(prev?.sections), lists: new Map(prev?.lists) };
  for (const name of PRIORITY_SECTIONS) {
    mid.sections.delete(name);
    mid.lists.delete(name);
    const json = next.sections.get(name);
    if (json !== undefined) mid.sections.set(name, json);
    const list = next.lists.get(name);
    if (list) mid.lists.set(name, list);
  }
  const rows = next.lists.get('sessions');
  if (rows) {
    const held = prev?.lists.get('sessions');
    const ids = rows.ids.filter((id) => !isEnded(rows.items.get(id)) || (held?.items.has(id) === true && !isEnded(held.items.get(id))));
    const items = new Map(ids.map((id) => [id, rows.items.get(id)!]));
    for (const id of held?.ids ?? []) {
      if (items.has(id) || !isEnded(held!.items.get(id))) continue;
      ids.push(id);
      items.set(id, held!.items.get(id)!);
    }
    mid.lists.set('sessions', { ids, items });
  }
  return mid;
}

/** The snapshot an index describes. */
export function tableOf(index: TableIndex): Body {
  const body: Body = {};
  for (const [name, json] of index.sections) body[name] = JSON.parse(json) as unknown;
  for (const [name, list] of index.lists) body[name] = list.ids.map((id) => parseFields(list.items.get(id)!));
  return body;
}

/** The snapshot after `delta`, or undefined when it does not fit what is held. `held` is not changed. */
export function applyDelta(held: Body, delta: SnapshotDelta): Body | undefined {
  const out: Body = { ...held };
  for (const name of delta.drop ?? []) delete out[name];
  Object.assign(out, delta.set);
  for (const [name, change] of Object.entries(delta.lists ?? {})) {
    const idField = KEYED_LISTS[name];
    const prev = out[name];
    if (!idField || !Array.isArray(prev)) return undefined;
    const ids = (prev as Item[]).map((item) => item[idField] as string);
    const items = new Map((prev as Item[]).map((item) => [item[idField] as string, item]));
    for (const item of change.put ?? []) items.set(item[idField] as string, item);
    for (const [id, set, gone] of change.patch ?? []) {
      const item = items.get(id);
      if (!item) return undefined;
      const next: Item = { ...item, ...set };
      for (const field of gone ?? []) delete next[field];
      items.set(id, next);
    }
    const order = change.order ? change.order.map((at) => (typeof at === 'number' ? ids[at] : at)) : ids;
    const list: Item[] = [];
    for (const id of order) {
      const item = id === undefined ? undefined : items.get(id);
      if (!item) return undefined;
      list.push(item);
    }
    out[name] = list;
  }
  if (delta.nowMs !== undefined) out[CLOCK] = delta.nowMs;
  return out;
}

/** One message to send. `first` of two goes ahead of other bulk traffic; `rest` yields to it. */
export interface TableMessage {
  body: Body | SnapshotDelta;
  seq: number;
  part: 'whole' | 'first' | 'rest';
}

/** What one connection has been sent, and what it takes to bring it up to date. */
export class TableSender {
  private sent: TableIndex | undefined;
  private seq = 0;

  constructor(private readonly deferMinChars: number = DEFER_MIN_CHARS) {}

  /** The page holds nothing, or nothing it can build on: the next message is whole. */
  reset(): void {
    this.sent = undefined;
  }

  /** `body` is the snapshot, `index` its `indexTable` taken just now. */
  next(body: Body, index: TableIndex): TableMessage[] {
    const prev = this.sent;
    this.sent = index;
    const nowMs = typeof body[CLOCK] === 'number' ? (body[CLOCK] as number) : undefined;
    const clock = nowMs === undefined ? {} : { nowMs };
    const mid = priorityOverlay(prev, index);
    const rest = diffTable(mid, index);
    const large = JSON.stringify(rest).length >= this.deferMinChars;
    if (large) {
      const ahead = prev ? diffTable(prev, mid) : undefined;
      // Nothing in the priority part moved: there is nothing to send ahead.
      if (!ahead || ahead.set || ahead.lists || ahead.drop) {
        const first: Body | SnapshotDelta = ahead ? { ...ahead, ...clock, partial: true } : { ...tableOf(mid), ...clock, partial: true };
        return [
          { body: first, seq: ++this.seq, part: 'first' },
          { body: { ...rest, ...clock }, seq: ++this.seq, part: 'rest' },
        ];
      }
    }
    const whole = prev ? { ...diffTable(prev, index), ...clock } : body;
    return [{ body: whole, seq: ++this.seq, part: large ? 'rest' : 'whole' }];
  }
}

export type TableReceipt =
  /** `body` is the whole snapshot to show; `partial`, only its priority part is up to date. */
  | { kind: 'table'; body: Body; partial: boolean; /** Nothing was held before: a partial one is missing the rest. */ incomplete: boolean }
  | { kind: 'repeat' }
  | { kind: 'resync' };

/** What the page holds of the table. */
export class TableReceiver {
  /** Exactly what this connection has sent: what a delta is applied to. */
  private basis: Body | undefined;
  /** The last whole table, kept on screen under a new connection's priority part until the rest comes. */
  private last: Body | undefined;
  private fromNothing = false;
  /** The last message applied on this connection. Undefined: a delta cannot be applied. */
  private seq: number | undefined;
  private asked = false;

  /** A new socket: what is held stays on screen, but no delta builds on it. */
  connected(): void {
    this.seq = undefined;
    this.asked = false;
  }

  receive(body: { type?: unknown; partial?: unknown }, seq: number | undefined): TableReceipt {
    if (body.type === 'snapshot') {
      this.asked = false;
      const { partial, ...fields } = body as Body & { partial?: unknown };
      return this.applied(fields, seq, partial === true, partial === true);
    }
    if (this.seq !== undefined && seq !== undefined && seq <= this.seq) return { kind: 'repeat' };
    const next = this.basis && this.seq !== undefined && seq === this.seq + 1 ? applyDelta(this.basis, body as SnapshotDelta) : undefined;
    if (!next) {
      this.seq = undefined;
      if (this.asked) return { kind: 'repeat' };
      this.asked = true;
      return { kind: 'resync' };
    }
    const partial = body.partial === true;
    return this.applied(next, seq, partial, partial && this.fromNothing);
  }

  private applied(basis: Body, seq: number | undefined, partial: boolean, fromNothing: boolean): TableReceipt {
    this.basis = basis;
    this.seq = seq;
    this.fromNothing = fromNothing;
    if (!partial) this.last = basis;
    const body = fromNothing && this.last ? overlay(this.last, basis) : basis;
    return { kind: 'table', body, partial, incomplete: partial && !this.last };
  }
}

/** A priority part over an older whole table: its sections replace, and ended rows it left out stay. */
function overlay(last: Body, first: Body): Body {
  const out: Body = { ...last };
  for (const name of PRIORITY_SECTIONS) delete out[name];
  Object.assign(out, first);
  const rows = (first.sessions ?? []) as Item[];
  const sent = new Set(rows.map((r) => r.key));
  const kept = ((last.sessions ?? []) as Item[]).filter((r) => r.status === 'ended' && !sent.has(r.key));
  out.sessions = [...rows, ...kept];
  return out;
}
