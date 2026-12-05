/**
 * Why the next conversation is about to open (#201), told across bundles: the table and the
 * shell are in the workbench bundle, the attention tracker in the shim, so the cause travels as
 * a DOM event on the window rather than a shared module. Dispatch is synchronous, so a cause
 * noted just before a row click is there when the click's envelope goes out.
 */
import {
  HANDOFF_EVIDENCE,
  INBOX_ACTION_KINDS,
  INBOX_ACTION_WHERES,
  INBOX_FILTER_KINDS,
  INBOX_NEXT_TARGETS,
  INBOX_NEXT_VIAS,
  isSessionKey,
  PANE_VIAS,
  ROW_PEEK_HOWS,
  type HandoffEvidence,
  type InboxActionKind,
  type InboxActionWhere,
  type InboxFilterKind,
  type InboxNextTarget,
  type InboxNextVia,
  type PaneVia,
  type RowPeekHow,
} from '../../shared/attention';
import type { ReadState } from '../../shared/readState';

export const OPEN_CAUSE_EVENT = 'aw:open-cause';

export function noteOpenCause(via: PaneVia): void {
  window.dispatchEvent(new CustomEvent(OPEN_CAUSE_EVENT, { detail: via }));
}

export const INBOX_FILTER_EVENT = 'aw:inbox-filter';

/** The Inbox's project filter changed (#205): told to the shim the same way, for its `inbox.filter` record. */
export function noteInboxFilter(filter: InboxFilterKind): void {
  window.dispatchEvent(new CustomEvent(INBOX_FILTER_EVENT, { detail: filter }));
}

export function onInboxFilter(listener: (filter: InboxFilterKind) => void): void {
  window.addEventListener(INBOX_FILTER_EVENT, (e) => {
    const filter = (e as CustomEvent<unknown>).detail;
    if (INBOX_FILTER_KINDS.includes(filter as InboxFilterKind)) listener(filter as InboxFilterKind);
  });
}

export const INBOX_ACTION_EVENT = 'aw:inbox-action';
export const ROW_PEEK_EVENT = 'aw:row-peek';

interface InboxActionDetail {
  session: string;
  action: InboxActionKind;
  where: InboxActionWhere;
}
interface RowPeekDetail {
  session: string;
  how: RowPeekHow;
  ms: number;
}

/** An Inbox action (#207), told to the shim for its `inbox.action` record. */
export function noteInboxAction(session: string, action: InboxActionKind, where: InboxActionWhere): void {
  window.dispatchEvent(new CustomEvent<InboxActionDetail>(INBOX_ACTION_EVENT, { detail: { session, action, where } }));
}

export function onInboxAction(listener: (d: InboxActionDetail) => void): void {
  window.addEventListener(INBOX_ACTION_EVENT, (e) => {
    const d = (e as CustomEvent<Partial<InboxActionDetail> | undefined>).detail;
    if (!d || typeof d.session !== 'string') return;
    if (!INBOX_ACTION_KINDS.includes(d.action as InboxActionKind) || !INBOX_ACTION_WHERES.includes(d.where as InboxActionWhere)) return;
    listener(d as InboxActionDetail);
  });
}

/** A row peek (#207), told to the shim for its `row.peek` record. */
export function noteRowPeek(session: string, how: RowPeekHow, ms: number): void {
  window.dispatchEvent(new CustomEvent<RowPeekDetail>(ROW_PEEK_EVENT, { detail: { session, how, ms } }));
}

export function onRowPeek(listener: (d: RowPeekDetail) => void): void {
  window.addEventListener(ROW_PEEK_EVENT, (e) => {
    const d = (e as CustomEvent<Partial<RowPeekDetail> | undefined>).detail;
    if (!d || typeof d.session !== 'string' || typeof d.ms !== 'number' || !ROW_PEEK_HOWS.includes(d.how as RowPeekHow)) return;
    listener(d as RowPeekDetail);
  });
}

export const INBOX_NEXT_EVENT = 'aw:inbox-next';

interface InboxNextDetail {
  via: InboxNextVia;
  target: InboxNextTarget;
  session?: string;
}

/** The next Inbox item was asked for (#209), told to the shim for its `inbox.next` record. */
export function noteInboxNext(via: InboxNextVia, target: InboxNextTarget, session?: string): void {
  window.dispatchEvent(new CustomEvent<InboxNextDetail>(INBOX_NEXT_EVENT, { detail: { via, target, ...(session !== undefined ? { session } : {}) } }));
}

export function onInboxNext(listener: (d: InboxNextDetail) => void): void {
  window.addEventListener(INBOX_NEXT_EVENT, (e) => {
    const d = (e as CustomEvent<Partial<InboxNextDetail> | undefined>).detail;
    if (!d || !INBOX_NEXT_VIAS.includes(d.via as InboxNextVia) || !INBOX_NEXT_TARGETS.includes(d.target as InboxNextTarget)) return;
    if (d.session !== undefined && !isSessionKey(d.session)) return;
    listener(d as InboxNextDetail);
  });
}

export function onOpenCause(listener: (via: PaneVia) => void): void {
  window.addEventListener(OPEN_CAUSE_EVENT, (e) => {
    const via = (e as CustomEvent<unknown>).detail;
    if (PANE_VIAS.includes(via as PaneVia)) listener(via as PaneVia);
  });
}

export const HANDOFF_SHOWN_EVENT = 'aw:handoff-shown';

/** A handoff card was shown for a finished turn (#208): its read style and evidence flags. Never its text. */
export interface HandoffShownNote {
  session: string;
  read: ReadState;
  evidence: HandoffEvidence[];
}

export function noteHandoffShown(note: HandoffShownNote): void {
  window.dispatchEvent(new CustomEvent(HANDOFF_SHOWN_EVENT, { detail: note }));
}

export function onHandoffShown(listener: (note: HandoffShownNote) => void): void {
  window.addEventListener(HANDOFF_SHOWN_EVENT, (e) => {
    const n = (e as CustomEvent<Partial<HandoffShownNote> | null>).detail;
    if (!n || !isSessionKey(n.session) || !Array.isArray(n.evidence)) return;
    if (n.read !== 'unread' && n.read !== 'reviewed' && n.read !== 'snoozed') return;
    const evidence = HANDOFF_EVIDENCE.filter((f) => n.evidence!.includes(f));
    if (evidence.length === 0) return;
    listener({ session: n.session, read: n.read, evidence });
  });
}
