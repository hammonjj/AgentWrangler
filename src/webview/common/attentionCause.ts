/**
 * Why the next conversation is about to open (#201), told across bundles: the table and the
 * shell are in the workbench bundle, the attention tracker in the shim, so the cause travels as
 * a DOM event on the window rather than a shared module. Dispatch is synchronous, so a cause
 * noted just before a row click is there when the click's envelope goes out.
 */
import { PANE_VIAS, type PaneVia } from '../../shared/attention';

export const OPEN_CAUSE_EVENT = 'aw:open-cause';

export function noteOpenCause(via: PaneVia): void {
  window.dispatchEvent(new CustomEvent(OPEN_CAUSE_EVENT, { detail: via }));
}

export function onOpenCause(listener: (via: PaneVia) => void): void {
  window.addEventListener(OPEN_CAUSE_EVENT, (e) => {
    const via = (e as CustomEvent<unknown>).detail;
    if (PANE_VIAS.includes(via as PaneVia)) listener(via as PaneVia);
  });
}
