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
  isSessionKey,
  PANE_VIAS,
  type HandoffEvidence,
  type InboxActionKind,
  type InboxActionWhere,
  type InboxFilterKind,
  type PaneVia,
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

export function onOpenCause(listener: (via: PaneVia) => void): void {
  window.addEventListener(OPEN_CAUSE_EVENT, (e) => {
    const via = (e as CustomEvent<unknown>).detail;
    if (PANE_VIAS.includes(via as PaneVia)) listener(via as PaneVia);
  });
}

export const INBOX_ACTION_EVENT = 'aw:inbox-action';

/** An action from the Inbox or the handoff card (#208, §8.2 `inbox.action`): which, where, and on which session. */
export interface InboxActionNote {
  session: string;
  action: InboxActionKind;
  where: InboxActionWhere;
}

export function noteInboxAction(note: InboxActionNote): void {
  window.dispatchEvent(new CustomEvent(INBOX_ACTION_EVENT, { detail: note }));
}

export function onInboxAction(listener: (note: InboxActionNote) => void): void {
  window.addEventListener(INBOX_ACTION_EVENT, (e) => {
    const n = (e as CustomEvent<Partial<InboxActionNote> | null>).detail;
    if (!n || !isSessionKey(n.session)) return;
    if (!INBOX_ACTION_KINDS.includes(n.action as InboxActionKind) || !INBOX_ACTION_WHERES.includes(n.where as InboxActionWhere)) return;
    listener({ session: n.session, action: n.action as InboxActionKind, where: n.where as InboxActionWhere });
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
