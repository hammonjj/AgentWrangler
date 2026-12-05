/**
 * Why the next conversation is about to open (#201), told across bundles: the table and the
 * shell are in the workbench bundle, the attention tracker in the shim, so the cause travels as
 * a DOM event on the window rather than a shared module. Dispatch is synchronous, so a cause
 * noted just before a row click is there when the click's envelope goes out.
 */
import { INBOX_FILTER_KINDS, PANE_VIAS, type InboxFilterKind, type PaneVia } from '../../shared/attention';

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
