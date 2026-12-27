/**
 * The daemon's side of the work cards (#253): one agent's work and activity, from the same
 * projection as the work panel (#248) plus the journal. Reads only: nothing here sends to a
 * provider, starts a turn or raises a notice.
 */
import type { WorkStore } from '../core/workStore';
import type { WorkJournal } from '../core/workJournal';
import { buildFeed, CARD_CLOSED_LIMIT, type WorkCardsData } from '../shared/workCards';
import { buildWorkPanel } from '../shared/workPanel';

export interface WorkCardsDeps {
  store: Pick<WorkStore, 'list'>;
  journal: Pick<WorkJournal, 'list'>;
}

export type WorkCardsSource = (agentId: string, agentName: string | undefined) => WorkCardsData;

export function createWorkCardsSource(deps: WorkCardsDeps): WorkCardsSource {
  return (agentId, agentName) => {
    const mine = deps.store.list.filter((w) => w.ownerAgentId === agentId).sort((a, b) => b.updatedAt - a.updatedAt);
    let closed = 0;
    const kept = mine.filter((w) => w.closeout.status === 'open' || ++closed <= CARD_CLOSED_LIMIT);
    const journal = deps.journal.list().filter((e) => e.ownerAgentId === agentId);
    // One item at a time: the panel's per-project cap on finished work is not this one.
    const items = kept.flatMap((w) => buildWorkPanel({ work: [w], journal, unfiled: [], agentName: () => agentName }).items);
    return {
      agentId,
      items,
      retried: kept.flatMap((w) => w.workers.flatMap((k) => (k.retryOf ? [k.retryOf] : []))),
      feed: buildFeed(kept, journal),
      older: Math.max(0, closed - CARD_CLOSED_LIMIT),
    };
  };
}
